// 与 styles/responsive.css 中侧栏改为抽屉的断点一致
const drawerMedia = '(max-width: 860px)';

function isDrawer() {
    return window.matchMedia(drawerMedia).matches;
}

function getSidebar(elements) {
    return elements.app.querySelector('.sidebar');
}

export function isSidebarOpen(elements) {
    return isDrawer() && Boolean(getSidebar(elements)?.classList.contains('open'));
}

// 收起的抽屉立即 inert，不等收起动画结束；宽屏侧栏常驻，始终可用
export function setSidebarOpen(elements, open) {
    const sidebar = getSidebar(elements);
    if (!sidebar) {
        return;
    }

    sidebar.classList.toggle('open', open);
    sidebar.inert = isDrawer() && !open;
    elements.mobileMenuButton.setAttribute('aria-expanded', String(open));
}

export function toggleSidebar(elements) {
    const open = !isSidebarOpen(elements);
    setSidebarOpen(elements, open);
    // 焦点落在侧栏容器上：导航列表重新渲染时不会丢失，直接按 Enter 也不会跳页
    const target = open ? getSidebar(elements) : elements.mobileMenuButton;
    target?.focus({ preventScroll: true });
}

export function bindSidebarBreakpoint(elements) {
    setSidebarOpen(elements, false);
    window.matchMedia(drawerMedia).addEventListener('change', () => {
        const hadFocus = getSidebar(elements)?.contains(document.activeElement);
        setSidebarOpen(elements, false);
        if (hadFocus && isDrawer()) {
            elements.mobileMenuButton.focus({ preventScroll: true });
        }
    });
}
