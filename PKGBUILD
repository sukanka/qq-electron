# Maintainer: sukanka

_base_pkgver=3.2.36-55539
_nt_ver=9.9.38
_md5=005a66c9
_electron=electron40
pkgname=qq-electron
pkgver="${_base_pkgver//-/_}"
pkgrel=4
pkgdesc='Tencent QQ running on the system Electron 40 runtime'
arch=('x86_64')
url='https://im.qq.com/linuxqq/index.shtml'
license=('LicenseRef-Tencent-QQ')
depends=($_electron libssh2 libunwind glib2 xdg-desktop-portal wayland)
makedepends=('asar' 'git' 'nodejs' 'wayland-protocols>=1.39')
optdepends=(
    'gjs: GNOME Wayland screenshot support'
    'libappindicator-gtk3: system tray icon support'
    'xdg-desktop-portal-gtk: OpenURI portal backend if the desktop does not provide one'
)
provides=('qq' 'linuxqq')
conflicts=('linuxqq' 'linuxqq-nt-bwrap')

_url_prefix="https://qqdl.gtimg.cn/qqfile/QQNT/${_nt_ver}/beta/${_md5}"
source_x86_64=("${_url_prefix}/linuxqq_${_base_pkgver}_amd64.deb")
source=(
    'git+https://github.com/sukanka/qq-electron.git'
    'qq-electron.sh'
)
sha256sums=('SKIP'
            'b8042dd1f0ce903570a3927eed4fc4e698ed94b96688b90ca5084d0684bffdf2')
sha256sums_x86_64=('1fe79bc980a022f9d0770fd89320773f709dbb796bb10abd3b3dd70ccc2453bd')

prepare() {
    local source_root="${srcdir}/linuxqq-root"

    rm -rf -- "${source_root}"
    install -d "${source_root}"
    tar --no-same-owner -xJf "${srcdir}/data.tar.xz" -C "${source_root}"
    node "${srcdir}/qq-electron/scripts/decrypt-application.js" \
        "${source_root}/opt/QQ/resources/app/application.asar" \
        "${source_root}/opt/QQ/qq"
    rm -f "${source_root}/opt/QQ/resources/app"/{libssh2.so.1,avsdk/bugly/libssh2.so.1,libunwind{,-x86_64}.so.8,avsdk/bugly/libunwind{,-x86_64}.so.8}

    cd "${source_root}"
    sed -i opt/QQ/resources/app/package.json \
        -e 's|"main": "./application.asar/app_launcher/index.js"|"main": "./main.js"|'

    sed -i usr/share/applications/qq.desktop \
        -e 's|^Exec=.*|Exec=/usr/bin/qq %U|' -e 's|^Icon=.*|Icon=qq|'
    sed -i ${srcdir}/qq-electron.sh -e "s|__ELECTRON__|${_electron}|"

}

build() {
    local protocol_dir
    protocol_dir=$(pkg-config --variable=pkgdatadir wayland-protocols)/staging/ext-data-control
    wayland-scanner client-header "${protocol_dir}/ext-data-control-v1.xml" \
        "${srcdir}/ext-data-control-client-protocol.h"
    wayland-scanner private-code "${protocol_dir}/ext-data-control-v1.xml" \
        "${srcdir}/ext-data-control-protocol.c"
    cc ${CPPFLAGS} ${CFLAGS} -std=gnu23 -fPIC -shared \
        -I/usr/include/node -I"${srcdir}" $(pkg-config --cflags gthread-2.0 wayland-client) \
        -o "${srcdir}/wayland-clipboard-offer.node" \
        "${srcdir}/qq-electron/wayland-clipboard-offer.c" "${srcdir}/ext-data-control-protocol.c" \
        ${LDFLAGS} $(pkg-config --libs gthread-2.0 wayland-client)

    cc ${CPPFLAGS} ${CFLAGS} -fPIC -shared \
        -Wl,-soname,libelectron-compat.so \
        -o "${srcdir}/libelectron-compat.so" \
        "${srcdir}/qq-electron/electron-compat.c" \
        ${LDFLAGS} -ldl

    cc ${CPPFLAGS} ${CFLAGS} -fPIC -shared -DNAPI_VERSION=8 \
        -I/usr/include/node $(pkg-config --cflags gio-unix-2.0) \
        -o "${srcdir}/portal-open-uri.node" \
        "${srcdir}/qq-electron/portal-open-uri.c" \
        ${LDFLAGS} $(pkg-config --libs gio-unix-2.0)
}

_hack_preloaders() {

    pushd ${pkgdir}/usr/lib/QQ/resources/app/
    local preload_loader _preloaders
    _preloaders=(
        ""
        Aux
        _browserview
        _chatwin
        _ex_browser
        _ex
        _login
        _qq_browser_base
        _qq_browser_mixed
        _qq_browser_simple
        _qzone_view
        _simple
        _webview
    )
    for preload_loader in "${_preloaders[@]}"; do
        ln session-preload.js "session-preload-p_preload${preload_loader}.js"
    done
    popd
}

package() {

    cd "${srcdir}/linuxqq-root"

    # FGESDK mistakes lowercase "qq" in native mapping paths for the main executable.
    install -d "${pkgdir}/usr/lib/QQ/resources"
    cp -ar "opt/QQ/resources/app" "${pkgdir}/usr/lib/QQ/resources/"
    cp -ar usr/share ${pkgdir}/usr/share
    install -Dm644 "opt/QQ/version.json" -t "${pkgdir}/usr/lib/QQ"
    install -Dm755 "${srcdir}/libelectron-compat.so" -t "${pkgdir}/usr/lib/QQ"
    install -Dm755 "${srcdir}/portal-open-uri.node" -t "${pkgdir}/usr/lib/QQ/resources/app"
    install -Dm755 "${srcdir}/wayland-clipboard-offer.node" -t "${pkgdir}/usr/lib/QQ/resources/app"
    install -Dm755 "${srcdir}/qq-electron.sh" "${pkgdir}/usr/bin/qq"

    cd ${srcdir}/qq-electron
    install -Dm644 *.js -t "${pkgdir}/usr/lib/QQ/resources/app"

    _hack_preloaders
}
