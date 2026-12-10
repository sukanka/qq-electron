/* One worker orders reads and publications on the first seat's regular
 * selection. It pumps Wayland, outgoing writes and the current receive pipe
 * independently of JS. */
#define _GNU_SOURCE
#define NAPI_VERSION 8
#include "ext-data-control-client-protocol.h"
#include <errno.h>
#include <fcntl.h>
#include <glib-unix.h>
#include <glib.h>
#include <node_api.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <wayland-client.h>

enum { SYNC_MS = 5000, READER_IDLE_MS = 30000, RECEIVE_MS = 30000, MAX_READERS = 64 };
enum { BLOCK_BYTES = 64 * 1024, MAX_RECEIVE_BYTES = 512 * 1024 * 1024 };
/* A Wayland request has a 16-bit size, a 12-byte string header and word
 * padding. */
enum { MAX_MIME_BYTES = 65519 };

typedef struct {
  napi_deferred deferred;
  GHashTable *formats;  /* publish: MIME name -> immutable GBytes */
  GPtrArray *preferred; /* read: MIME names in caller order */
  const char *type;     /* borrowed from preferred */
  GPtrArray *blocks;
  size_t size;
  napi_async_work copy_work;
  napi_ref reply;
  void *destination;
  const char *stage;
  int result; /* 1 = processed, 0 = unavailable, negative errno = failure */
} Job;

typedef struct {
  int fd;
  GBytes *bytes;
  size_t offset;
  gint64 deadline;
} Transfer;

typedef struct {
  struct wl_display *display;
  struct wl_registry *registry;
  struct wl_seat *seat;
  struct ext_data_control_manager_v1 *manager;
  struct ext_data_control_device_v1 *device;
  GHashTable *offers; /* proxy -> advertised MIME names */
  struct ext_data_control_offer_v1 *regular;
  uint64_t generation;
  uint32_t seat_id, manager_id;
  bool lost;
} Connection;

typedef struct {
  GQueue staging; /* JS only: a getter can reenter either method. */
  unsigned pending_js;
  napi_threadsafe_function results;
  GAsyncQueue *jobs;
  GThread *thread;
  int wake, stopping;
  /* Only the worker touches the Wayland objects and recipient fds. */
  Connection wl;
  GHashTable *sources;
  Transfer readers[MAX_READERS + 1];
  unsigned count;
  int receive_fd;
} Publisher;

static gint64 now_ms(void) { return g_get_monotonic_time() / 1000; }

/* Reserve one slot for the pipe the compositor routes back to our own source.
 */
static bool reader_slot(Publisher *p, int fd) {
  if (p->count < MAX_READERS) return true;
  if (p->count == G_N_ELEMENTS(p->readers) || p->receive_fd < 0) return false;
  struct stat input, output;
  return fstat(p->receive_fd, &input) == 0 && fstat(fd, &output) == 0 && input.st_dev == output.st_dev &&
         input.st_ino == output.st_ino;
}

static void send_bytes(void *data, struct ext_data_control_source_v1 *source, const char *mime, int fd) {
  Publisher *p = data;
  GHashTable *formats = g_hash_table_lookup(p->sources, source);
  GBytes *bytes = formats ? g_hash_table_lookup(formats, mime) : NULL;
  if (!bytes || !g_bytes_get_size(bytes) || !reader_slot(p, fd) ||
      !g_unix_set_fd_nonblocking(fd, TRUE, NULL)) {
    close(fd);
    return;
  }
  p->readers[p->count++] = (Transfer){fd, g_bytes_ref(bytes), 0, now_ms() + READER_IDLE_MS};
}

static void cancelled(void *data, struct ext_data_control_source_v1 *source) {
  g_hash_table_remove(((Publisher *)data)->sources, source);
}
static const struct ext_data_control_source_v1_listener source_events = {send_bytes, cancelled};

static void offered_type(void *names, struct ext_data_control_offer_v1 *, const char *mime) {
  g_hash_table_add(names, g_strdup(mime));
}
static const struct ext_data_control_offer_v1_listener offer_events = {offered_type};

static void data_offer(void *data, struct ext_data_control_device_v1 *,
                       struct ext_data_control_offer_v1 *offer) {
  Connection *c = data;
  GHashTable *names = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, NULL);
  g_hash_table_insert(c->offers, offer, names);
  ext_data_control_offer_v1_add_listener(offer, &offer_events, names);
}
static void selection(void *data, struct ext_data_control_device_v1 *,
                      struct ext_data_control_offer_v1 *offer) {
  Connection *c = data;
  if (c->regular == offer) return;
  if (c->regular) g_hash_table_remove(c->offers, c->regular);
  c->regular = offer;
  c->generation++;
}
static void primary_selection(void *data, struct ext_data_control_device_v1 *,
                              struct ext_data_control_offer_v1 *offer) {
  if (offer) g_hash_table_remove(((Connection *)data)->offers, offer);
}
static void finished(void *data, struct ext_data_control_device_v1 *) { ((Connection *)data)->lost = true; }
static const struct ext_data_control_device_v1_listener device_events = {.data_offer = data_offer,
                                                                         .selection = selection,
                                                                         .finished = finished,
                                                                         .primary_selection =
                                                                             primary_selection};

static void global(void *data, struct wl_registry *, uint32_t id, const char *name, uint32_t) {
  Connection *c = data;
  if (!c->seat_id && !strcmp(name, wl_seat_interface.name)) c->seat_id = id;
  if (!c->manager_id && !strcmp(name, ext_data_control_manager_v1_interface.name)) c->manager_id = id;
}
static void global_remove(void *data, struct wl_registry *, uint32_t id) {
  Connection *c = data;
  if (id == c->seat_id || id == c->manager_id) c->lost = true;
}
static const struct wl_registry_listener registry_events = {global, global_remove};

static void close_reader(Publisher *p, unsigned i) {
  close(p->readers[i].fd);
  g_bytes_unref(p->readers[i].bytes);
  p->readers[i] = p->readers[--p->count];
}

static bool write_ready(Transfer *t, short events, gint64 now) {
  if (now >= t->deadline || (events & (POLLERR | POLLHUP | POLLNVAL))) return false;
  if (!(events & POLLOUT)) return true;
  size_t size;
  const guint8 *bytes = g_bytes_get_data(t->bytes, &size);
  ssize_t n = write(t->fd, bytes + t->offset, MIN(size - t->offset, BLOCK_BYTES));
  if (n <= 0) return n < 0 && (errno == EAGAIN || errno == EINTR);
  t->offset += (size_t)n;
  t->deadline = now + READER_IDLE_MS;
  return t->offset < size;
}

/* Returns receive-fd readiness, or a negative display/poll error. */
static int pump(Publisher *p, gint64 deadline, int receive_fd) {
  struct wl_display *display = p->wl.display;
  struct pollfd fds[3 + G_N_ELEMENTS(p->readers)] = {
      {p->wake, POLLIN, 0}, {-1, POLLIN, 0}, {receive_fd, POLLIN, 0}};
  if (display) {
    fds[1].fd = wl_display_get_fd(display);
    if (wl_display_flush(display) < 0) {
      if (errno != EAGAIN) return -errno;
      fds[1].events |= POLLOUT;
    }
  }
  for (unsigned i = 0; i < p->count; i++) {
    fds[3 + i] = (struct pollfd){p->readers[i].fd, POLLOUT, 0};
    deadline = MIN(deadline, p->readers[i].deadline);
  }
  int timeout = deadline == G_MAXINT64 ? -1 : (int)MAX(0, deadline - now_ms());
  if (poll(fds, 3 + p->count, timeout) < 0) return errno == EINTR ? 0 : -errno;
  eventfd_t value;
  if (fds[0].revents & POLLIN) (void)eventfd_read(p->wake, &value);
  gint64 now = now_ms();
  for (unsigned i = p->count; i-- > 0;)
    if (!write_ready(&p->readers[i], fds[3 + i].revents, now)) close_reader(p, i);
  if (fds[1].revents & POLLIN) {
    /* We are the sole reader of this private display and its default queue. */
    if (wl_display_prepare_read(display) == 0 && wl_display_read_events(display) < 0) return -errno;
    if (wl_display_dispatch_pending(display) < 0) return -errno;
  }
  return (fds[1].revents & (POLLERR | POLLHUP | POLLNVAL)) ? -EPIPE : fds[2].revents;
}

static void synced(void *data, struct wl_callback *, uint32_t) { *(bool *)data = true; }
static const struct wl_callback_listener sync_events = {synced};

static int sync_display(Publisher *p) {
  struct wl_callback *callback = wl_display_sync(p->wl.display);
  if (!callback) return -ENOMEM;
  bool done = false;
  wl_callback_add_listener(callback, &sync_events, &done);
  gint64 deadline = now_ms() + SYNC_MS;
  int status = 0;
  while (!done && !status && !g_atomic_int_get(&p->stopping)) {
    status = now_ms() >= deadline ? -ETIMEDOUT : pump(p, deadline, -1);
  }
  wl_callback_destroy(callback);
  return status ? status : done ? 1 : -ECANCELED;
}

/* Use a nonblocking private connection, including when the listen backlog is
 * full. An inherited WAYLAND_SOCKET belongs to Electron; reconnect to its peer
 * if named. */
static int connect_display(Connection *c) {
  struct sockaddr_un addr = {.sun_family = AF_UNIX};
  socklen_t len = sizeof(addr);
  const char *inherited = g_getenv("WAYLAND_SOCKET");
  if (inherited) {
    gint64 fd;
    if (!g_ascii_string_to_signed(inherited, 10, 0, G_MAXINT, &fd, NULL)) return -EINVAL;
    if (getpeername((int)fd, (struct sockaddr *)&addr, &len) < 0) return -errno;
    if (len > sizeof(addr)) return -ENAMETOOLONG;
    if (addr.sun_family != AF_UNIX || len <= offsetof(struct sockaddr_un, sun_path)) return 0;
  } else {
    const char *name = g_getenv("WAYLAND_DISPLAY"), *runtime = g_getenv("XDG_RUNTIME_DIR");
    if (!name) name = "wayland-0";
    if (!g_path_is_absolute(name) && (!runtime || !g_path_is_absolute(runtime))) return 0;
    g_autofree char *path = g_path_is_absolute(name) ? g_strdup(name) : g_build_filename(runtime, name, NULL);
    if (g_strlcpy(addr.sun_path, path, sizeof(addr.sun_path)) >= sizeof(addr.sun_path)) return -ENAMETOOLONG;
  }
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  if (fd < 0) return -errno;
  if (connect(fd, (struct sockaddr *)&addr, len) < 0) {
    int error = errno;
    close(fd);
    return error == ENOENT || error == ECONNREFUSED ? 0 : -error;
  }
  c->display = wl_display_connect_to_fd(fd); /* takes ownership even on failure */
  return c->display ? 1 : -errno;
}

static int open_device(Publisher *p, Job *job) {
  Connection *c = &p->wl;
  job->stage = "Connecting to the Wayland display";
  int status = connect_display(c);
  if (status != 1) return status;
  job->stage = "Discovering the Wayland clipboard device";
  c->registry = wl_display_get_registry(c->display);
  if (!c->registry) return -ENOMEM;
  wl_registry_add_listener(c->registry, &registry_events, c);
  status = sync_display(p);
  if (status != 1 || c->lost || !c->seat_id || !c->manager_id) return status == 1 ? 0 : status;
  c->seat = wl_registry_bind(c->registry, c->seat_id, &wl_seat_interface, 1);
  c->manager = wl_registry_bind(c->registry, c->manager_id, &ext_data_control_manager_v1_interface, 1);
  if (!c->seat || !c->manager) return -ENOMEM;
  c->device = ext_data_control_manager_v1_get_data_device(c->manager, c->seat);
  if (!c->device) return -ENOMEM;
  c->offers = g_hash_table_new_full(NULL, NULL, (GDestroyNotify)ext_data_control_offer_v1_destroy,
                                    (GDestroyNotify)g_hash_table_unref);
  ext_data_control_device_v1_add_listener(c->device, &device_events, c);
  status = sync_display(p); /* A compositor may immediately finish the device. */
  return status == 1 && c->lost ? 0 : status;
}

static gboolean superseded(gpointer source, gpointer, gpointer current) { return source != current; }

static int publish_one(Publisher *p, Job *job) {
  job->stage = "Publishing the Wayland clipboard selection";
  struct ext_data_control_source_v1 *source = ext_data_control_manager_v1_create_data_source(p->wl.manager);
  if (!source) return -ENOMEM;
  ext_data_control_source_v1_add_listener(source, &source_events, p);
  GHashTableIter iter;
  gpointer mime;
  g_hash_table_iter_init(&iter, job->formats);
  while (g_hash_table_iter_next(&iter, &mime, NULL))
    ext_data_control_source_v1_offer(source, mime);
  g_hash_table_insert(p->sources, source, g_steal_pointer(&job->formats));
  ext_data_control_device_v1_set_selection(p->wl.device, source);
  int status = sync_display(p);
  if (status == 1 && p->wl.lost) return -ENODEV;
  if (status == 1) g_hash_table_foreach_remove(p->sources, superseded, source);
  return status;
}

static void disconnect_display(Publisher *p) {
  Connection *c = &p->wl;
  g_hash_table_remove_all(p->sources);
  g_clear_pointer(&c->offers, g_hash_table_unref);
  if (c->device) ext_data_control_device_v1_destroy(c->device);
  if (c->manager) ext_data_control_manager_v1_destroy(c->manager);
  if (c->seat) wl_seat_destroy(c->seat);
  if (c->registry) wl_registry_destroy(c->registry);
  if (c->display) wl_display_disconnect(c->display);
  *c = (Connection){0};
}

/* During discovery or a read's initial sync, a missing display/device permits
 * fallback. */
static int device_status(Connection *c, int status) {
  if (status == -EPIPE || status == -ECONNRESET || (status == 1 && c->lost)) return 0;
  return status;
}

static int receive_bytes(Publisher *p, Job *job, int fd, uint64_t generation) {
  g_autoptr(GPtrArray) blocks = g_ptr_array_new_with_free_func(g_free);
  gint64 deadline = now_ms() + RECEIVE_MS;
  size_t size = 0;
  while (!g_atomic_int_get(&p->stopping)) {
    if (now_ms() >= deadline) return -ETIMEDOUT;
    int ready = pump(p, deadline, fd);
    if (ready < 0) return ready;
    if (p->wl.lost) return -ENODEV;
    if (!ready) continue;
    size_t index = size / BLOCK_BYTES, offset = size % BLOCK_BYTES;
    if (index == blocks->len) {
      void *block = g_try_malloc(BLOCK_BYTES);
      if (!block) return -ENOMEM;
      g_ptr_array_add(blocks, block);
    }
    guint8 *block = g_ptr_array_index(blocks, index);
    ssize_t n = read(fd, block + offset, BLOCK_BYTES - offset);
    if (n < 0) {
      if (errno == EAGAIN || errno == EINTR) continue;
      return -errno;
    }
    if (!n) {
      /* An inert offer can close the fd just like a legitimately empty source.
       */
      if (!size) {
        int status = sync_display(p);
        if (status != 1) return status;
        if (p->wl.lost) return -ENODEV;
        if (generation != p->wl.generation) return -ESTALE;
      }
      /* Keep only the used tail while JS is busy with other work. */
      if (!offset)
        g_ptr_array_remove_index_fast(blocks, index);
      else {
        void *tail = g_try_realloc(block, offset);
        if (tail) g_ptr_array_index(blocks, index) = tail;
      }
      job->blocks = g_steal_pointer(&blocks);
      job->size = size;
      return 1;
    }
    size += (size_t)n;
    if (size > MAX_RECEIVE_BYTES) return -EFBIG;
  }
  return -ECANCELED;
}

static int read_one(Publisher *p, Job *job) {
  Connection *c = &p->wl;
  job->stage = "Synchronizing the regular Wayland clipboard offer";
  int status = device_status(c, sync_display(p));
  if (status != 1) return status;
  if (!c->regular) return 1;
  GHashTable *names = g_hash_table_lookup(c->offers, c->regular);
  if (!names) return -EPROTO;
  for (guint i = 0; i < job->preferred->len; i++) {
    const char *mime = g_ptr_array_index(job->preferred, i);
    if (!g_hash_table_contains(names, mime)) continue;
    job->type = mime;
    job->stage = "Receiving the selected Wayland clipboard format";
    int fds[2];
    if (pipe2(fds, O_CLOEXEC) < 0) return -errno;
    /* Peer writers may expect a blocking fd. Only our read end is nonblocking.
     */
    if (fcntl(fds[0], F_SETFL, O_NONBLOCK) < 0) {
      status = -errno;
      close(fds[1]);
    } else {
      ext_data_control_offer_v1_receive(c->regular, mime, fds[1]);
      close(fds[1]);
      p->receive_fd = fds[0];
      status = receive_bytes(p, job, fds[0], c->generation);
      p->receive_fd = -1;
    }
    close(fds[0]);
    return status;
  }
  return 1; /* The synchronized regular offer has no preferred format. */
}

static int process_job(Publisher *p, Job *job) {
  if (!p->wl.device) {
    int status = device_status(&p->wl, open_device(p, job));
    if (status != 1) {
      disconnect_display(p);
      return status;
    }
  }
  int status = job->preferred ? read_one(p, job) : publish_one(p, job);
  /* A failed receive pipe is independent of our live clipboard source. */
  if (status == 0 || (!job->preferred && status < 0) || p->wl.lost || wl_display_get_error(p->wl.display))
    disconnect_display(p);
  return status;
}

static void free_job(gpointer data) {
  Job *job = data;
  g_clear_pointer(&job->formats, g_hash_table_unref);
  g_clear_pointer(&job->preferred, g_ptr_array_unref);
  g_clear_pointer(&job->blocks, g_ptr_array_unref);
  g_free(job);
}

static gpointer run(gpointer data) {
  Publisher *p = data;
  p->receive_fd = -1;
  sigset_t signals;
  sigemptyset(&signals);
  sigaddset(&signals, SIGPIPE);
  int mask_error = pthread_sigmask(SIG_BLOCK, &signals, NULL);
  p->sources = g_hash_table_new_full(NULL, NULL, (GDestroyNotify)ext_data_control_source_v1_destroy,
                                     (GDestroyNotify)g_hash_table_unref);
  while (!g_atomic_int_get(&p->stopping)) {
    Job *job = g_async_queue_try_pop(p->jobs);
    if (pump(p, job ? now_ms() : G_MAXINT64, -1) < 0 || p->wl.lost) disconnect_display(p);
    if (!job) continue;
    job->stage = "Blocking SIGPIPE on the clipboard thread";
    job->result = mask_error ? -mask_error : process_job(p, job);
    g_clear_pointer(&job->formats, g_hash_table_unref);
    if (napi_call_threadsafe_function(p->results, job, napi_tsfn_nonblocking) != napi_ok) {
      free_job(job);
      break;
    }
  }
  disconnect_display(p);
  g_hash_table_unref(p->sources);
  while (p->count)
    close_reader(p, p->count - 1);
  return NULL;
}

static void reject(napi_env env, napi_deferred deferred, const char *message, bool type_error) {
  napi_value text, error;
  bool pending;
  if (napi_is_exception_pending(env, &pending) != napi_ok) return;
  if (pending) {
    if (napi_get_and_clear_last_exception(env, &error) != napi_ok) return;
  } else {
    if (napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text) != napi_ok) return;
    napi_status status = type_error ? napi_create_type_error(env, NULL, text, &error)
                                    : napi_create_error(env, NULL, text, &error);
    if (status != napi_ok) return;
  }
  napi_reject_deferred(env, deferred, error);
}

/* Electron's memory cage needs a Node-allocated Buffer. Pin the private reply
 * while a pool thread copies the payload, leaving both JS and Wayland free. */
static void copy_blocks(napi_env, void *data) {
  Job *job = data;
  for (size_t offset = 0; offset < job->size; offset += BLOCK_BYTES)
    memcpy((guint8 *)job->destination + offset, g_ptr_array_index(job->blocks, offset / BLOCK_BYTES),
           MIN(job->size - offset, BLOCK_BYTES));
  g_clear_pointer(&job->blocks, g_ptr_array_unref);
}

static void copy_done(napi_env env, napi_status status, void *data) {
  Job *job = data;
  napi_value value;
  if (status == napi_ok && napi_get_reference_value(env, job->reply, &value) == napi_ok)
    napi_resolve_deferred(env, job->deferred, value);
  else
    reject(env, job->deferred, "Could not complete the clipboard Buffer", false);
  napi_delete_reference(env, job->reply);
  napi_delete_async_work(env, job->copy_work);
  free_job(job);
}

static bool queue_buffer(napi_env env, Job *job) {
  napi_value type, buffer, reply, name;
  if (napi_create_string_utf8(env, job->type, NAPI_AUTO_LENGTH, &type) != napi_ok ||
      napi_create_buffer(env, job->size, &job->destination, &buffer) != napi_ok ||
      napi_create_object(env, &reply) != napi_ok)
    return false;
  napi_property_descriptor fields[] = {
      {.utf8name = "type", .value = type, .attributes = napi_default_jsproperty},
      {.utf8name = "data", .value = buffer, .attributes = napi_default_jsproperty}};
  if (napi_define_properties(env, reply, G_N_ELEMENTS(fields), fields) != napi_ok ||
      napi_create_string_utf8(env, "Wayland clipboard read", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      napi_create_reference(env, reply, 1, &job->reply) != napi_ok)
    return false;
  if (napi_create_async_work(env, NULL, name, copy_blocks, copy_done, job, &job->copy_work) == napi_ok) {
    if (napi_queue_async_work(env, job->copy_work) == napi_ok) return true;
    napi_delete_async_work(env, job->copy_work);
  }
  napi_delete_reference(env, job->reply);
  return false;
}

static void deliver(napi_env env, napi_value, void *context, void *data) {
  Publisher *p = context;
  Job *job = data;
  if (env) {
    if (job->result < 0) {
      const char *detail = g_strerror(-job->result);
      if (job->result == -ESTALE) detail = "the offer changed before any bytes arrived";
      if (job->result == -EFBIG) detail = "the clipboard payload exceeds the receive limit";
      g_autofree char *message = g_strdup_printf("%s: %s", job->stage, detail);
      reject(env, job->deferred, message, false);
    } else if (job->result && job->type) {
      if (queue_buffer(env, job))
        job = NULL; /* copy_done now owns it */
      else
        reject(env, job->deferred, "Could not allocate the clipboard read result", false);
    } else {
      napi_value value;
      napi_status status = job->result && job->preferred ? napi_get_null(env, &value)
                                                         : napi_get_boolean(env, job->result == 1, &value);
      if (status == napi_ok)
        napi_resolve_deferred(env, job->deferred, value);
      else
        reject(env, job->deferred, "Could not create the clipboard result", false);
    }
    if (--p->pending_js == 0) napi_unref_threadsafe_function(env, p->results);
  }
  if (job) free_job(job);
}

static const char invalid_input[] = "publish expects a nonempty object of MIME names and Buffers";

static const char invalid_preferences[] = "read expects an array of nonempty MIME names";

static char *mime_at(napi_env env, napi_value keys, uint32_t i, napi_value *key) {
  size_t len;
  if (napi_get_element(env, keys, i, key) != napi_ok ||
      napi_get_value_string_utf8(env, *key, NULL, 0, &len) != napi_ok || !len || len > MAX_MIME_BYTES)
    return NULL;
  g_autofree char *name = g_malloc(len + 1);
  if (napi_get_value_string_utf8(env, *key, name, len + 1, NULL) != napi_ok || strlen(name) != len)
    return NULL;
  return g_steal_pointer(&name);
}

static const char *snapshot_preferences(napi_env env, napi_value array, Job *job) {
  bool is_array;
  uint32_t count;
  if (napi_is_array(env, array, &is_array) != napi_ok || !is_array ||
      napi_get_array_length(env, array, &count) != napi_ok)
    return invalid_preferences;
  job->preferred = g_ptr_array_new_with_free_func(g_free);
  for (uint32_t i = 0; i < count; i++) {
    napi_value key;
    char *name = mime_at(env, array, i, &key);
    if (!name) return invalid_preferences;
    g_ptr_array_add(job->preferred, name);
  }
  return NULL;
}

static const char *snapshot(napi_env env, napi_value object, Job *job) {
  napi_valuetype type;
  /* Node's napi_is_buffer also accepts other ArrayBuffer views. */
  napi_value keys, global_object, buffer_class;
  uint32_t count;
  if (napi_typeof(env, object, &type) != napi_ok || type != napi_object ||
      napi_get_all_property_names(env, object, napi_key_own_only, napi_key_enumerable | napi_key_skip_symbols,
                                  napi_key_numbers_to_strings, &keys) != napi_ok ||
      napi_get_array_length(env, keys, &count) != napi_ok || !count ||
      napi_get_global(env, &global_object) != napi_ok ||
      napi_get_named_property(env, global_object, "Buffer", &buffer_class) != napi_ok)
    return invalid_input;
  job->formats = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, (GDestroyNotify)g_bytes_unref);
  for (uint32_t i = 0; i < count; i++) {
    napi_value key, value;
    size_t size;
    bool buffer;
    void *bytes;
    g_autofree char *mime = mime_at(env, keys, i, &key);
    if (!mime || g_hash_table_contains(job->formats, mime) ||
        napi_get_property(env, object, key, &value) != napi_ok ||
        napi_is_buffer(env, value, &buffer) != napi_ok || !buffer ||
        napi_instanceof(env, value, buffer_class, &buffer) != napi_ok || !buffer ||
        napi_get_buffer_info(env, value, &bytes, &size) != napi_ok)
      return invalid_input;
    void *copy = g_try_malloc(size);
    if (size) {
      if (!copy) return "Insufficient memory to copy the clipboard Buffer";
      memcpy(copy, bytes, size);
    }
    g_hash_table_insert(job->formats, g_steal_pointer(&mime), g_bytes_new_take(copy, size));
  }
  return NULL;
}

static void wake_worker(Publisher *p) {
  while (eventfd_write(p->wake, 1) < 0 && errno == EINTR) {
  }
}

static napi_value enqueue(napi_env env, napi_callback_info info, bool reading) {
  size_t argc = 1;
  napi_value object, promise;
  void *data;
  if (napi_get_cb_info(env, info, &argc, &object, NULL, &data) != napi_ok) return NULL;
  Publisher *p = data;
  Job *job = g_new0(Job, 1);
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok) {
    free_job(job);
    napi_throw_error(env, NULL, "Could not create the clipboard Promise");
    return NULL;
  }
  bool outer = g_queue_is_empty(&p->staging);
  g_queue_push_tail(&p->staging, job);
  const char *invalid = reading ? invalid_preferences : invalid_input;
  const char *error = !argc     ? invalid
                      : reading ? snapshot_preferences(env, object, job)
                                : snapshot(env, object, job);
  if (!error && !p->pending_js && napi_ref_threadsafe_function(env, p->results) != napi_ok)
    error = "Could not retain the clipboard completion callback";
  if (error) {
    reject(env, job->deferred, error, error == invalid);
    g_queue_remove(&p->staging, job);
    free_job(job);
  } else {
    p->pending_js++;
  }
  if (outer) {
    while ((job = g_queue_pop_head(&p->staging)))
      g_async_queue_push(p->jobs, job);
    wake_worker(p);
  }
  return promise;
}

static napi_value publish(napi_env env, napi_callback_info info) { return enqueue(env, info, false); }
static napi_value read_clipboard(napi_env env, napi_callback_info info) { return enqueue(env, info, true); }

static void cleanup(void *data) {
  Publisher *p = data;
  g_atomic_int_set(&p->stopping, 1);
  wake_worker(p);
  if (p->thread) g_thread_join(p->thread);
  napi_release_threadsafe_function(p->results, napi_tsfn_abort);
}

static void finalize(napi_env, void *data, void *) {
  Publisher *p = data;
  if (p->wake >= 0) close(p->wake);
  g_async_queue_unref(p->jobs);
  g_queue_clear_full(&p->staging, free_job);
  g_free(p);
}

NAPI_MODULE_INIT() {
  Publisher *p = g_new0(Publisher, 1);
  p->jobs = g_async_queue_new_full(free_job);
  p->wake = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
  napi_value name;
  if (p->wake < 0 || napi_create_string_utf8(env, "Wayland clipboard", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      napi_create_threadsafe_function(env, NULL, NULL, name, 0, 1, p, finalize, p, deliver, &p->results) !=
          napi_ok) {
    finalize(env, p, NULL);
  } else {
    napi_property_descriptor methods[] = {{.utf8name = "publish", .method = publish, .data = p},
                                          {.utf8name = "read", .method = read_clipboard, .data = p}};
    if (napi_unref_threadsafe_function(env, p->results) == napi_ok &&
        (p->thread = g_thread_try_new("qq-clipboard", run, p, NULL)) &&
        napi_add_env_cleanup_hook(env, cleanup, p) == napi_ok)
      return napi_define_properties(env, exports, G_N_ELEMENTS(methods), methods) == napi_ok ? exports : NULL;
    cleanup(p);
  }
  napi_throw_error(env, NULL, "Could not initialize the Wayland clipboard");
  return NULL;
}
