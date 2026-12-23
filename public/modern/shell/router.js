import { routeAliases, routeLabels } from '../core/constants.js';
import { getScrollTop, restoreScrollTop } from '../core/scroll-state.js';
import { setSidebarOpen } from './sidebar.js';

const chatResourceListSelector = '.chat-browser .chat-browser-panel:first-child .resource-list';
const groupRouteListSelector = '.split-grid > .panel:first-child .resource-list';

export function createRouter({
    state,
    elements,
    routeModules,
    render,
    loadData,
    loadWorldDetail,
    prepareChatForSelectedContext,
    selectLatestUnreadChatTarget,
    clearChatSearch,
    clearChatTransientState,
    beginCharacterCreate,
    beginGroupCreate,
    beginWorldbookCreate,
    selectPreset,
    toggleInspector,
    toggleChatSidebar,
    refreshItemizedPromptOnInspectorOpen,
    refreshItemizedPrompt,
    toggleItemizedPrompt,
    // 预估下次发送（actions/prompt-estimate.js）；未接入时什么也不做
    estimatePrompt = async (/** @type {{ manual?: boolean }} */ _options = {}) => {},
    estimatePromptOnInspectorOpen = () => {},
    closePalette,
    closeChatSidebarForMobileSelection,
    getBackgroundFilename,
    runChatGlobalSearch,
}) {
    async function setRoute(requestedRouteId) {
        const alias = routeAliases[requestedRouteId];
        const routeId = alias?.route || requestedRouteId;
        if (!routeLabels[routeId]) {
            return;
        }
        if (alias?.settingsSection) {
            state.settingsSection = alias.settingsSection;
            localStorage.setItem('st-modern-settings-section', alias.settingsSection);
        }

        state.route = routeId;
        const url = new URL(window.location.href);
        url.searchParams.set('view', routeId);
        window.history.replaceState({}, '', url);
        elements.content.focus({ preventScroll: true });
        render();

        if (routeId === 'chat') {
            await prepareChatForSelectedContext({ forceList: true });
            render();
        }
        if (routeId === 'worldbooks') {
            await loadWorldDetail(state.selected.worldbook);
            render();
        }
    }

    function startCommandAction(action) {
        switch (action) {
            case 'create-character':
                beginCharacterCreate();
                break;
            case 'create-group':
                beginGroupCreate();
                break;
            case 'create-worldbook':
                beginWorldbookCreate();
                break;
            default:
                break;
        }
    }

    function getRouteListScrollState(selector) {
        return {
            selector,
            scrollTop: getScrollTop(selector, elements.content),
        };
    }

    function restoreRouteListScrollState(scrollState) {
        if (!scrollState) {
            return;
        }

        restoreScrollTop(scrollState.selector, scrollState.scrollTop, elements.content);
    }

    function getGroupSelectionScrollState() {
        if (state.route === 'chat') {
            return getRouteListScrollState(chatResourceListSelector);
        }
        if (state.route === 'groups') {
            return getRouteListScrollState(groupRouteListSelector);
        }

        return null;
    }

    // 按钮默认的鼠标聚焦会在 click 前清空作者的正文选区。
    elements.content.addEventListener?.('mousedown', event => {
        if (event.target.closest('[data-message-to-writing]')) event.preventDefault();
    });

    async function handleClick(event) {
        const toWriting = event.target.closest('[data-message-to-writing]');
        if (toWriting && state.route === 'chat') {
            routeModules.chat.openWritingDialog(toWriting, text => {
                if (routeModules.writing.startFromChat(text)) void setRoute('writing');
            });
            return;
        }

        if (event.target.closest('[data-toggle-inspector]')) {
            toggleInspector();
            if (state.inspectorOpen) {
                refreshItemizedPromptOnInspectorOpen();
                estimatePromptOnInspectorOpen();
            }
            return;
        }

        if (event.target.closest('[data-estimate-prompt]')) {
            await estimatePrompt({ manual: true });
            return;
        }

        if (event.target.closest('[data-refresh-itemized-prompt]')) {
            await refreshItemizedPrompt();
            return;
        }

        if (event.target.closest('[data-toggle-itemized-prompt]')) {
            toggleItemizedPrompt();
            return;
        }

        if (event.target.closest('[data-toggle-chat-sidebar]')) {
            toggleChatSidebar();
            return;
        }

        const routeButton = event.target.closest('button[data-route], a[data-route]');
        if (routeButton) {
            const openCharacterChat = routeButton.dataset.openCharacterChat;
            const openGroupChat = routeButton.dataset.openGroupChat;
            // 带 data-open-chat-file 的按钮（全部聊天搜索的结果）直接打开这个会话；其余入口只切到角色/群聊，会话由列表决定
            const openChatFile = routeButton.dataset.openChatFile || '';
            if (openCharacterChat) {
                state.chatMode = 'character';
                localStorage.setItem('st-modern-chat-mode', 'character');
                state.selected.character = openCharacterChat;
                state.selected.chat = openChatFile;
                clearChatTransientState();
                clearChatSearch();
            }
            if (openGroupChat) {
                state.chatMode = 'group';
                localStorage.setItem('st-modern-chat-mode', 'group');
                state.selected.group = openGroupChat;
                state.selected.chat = openChatFile;
                clearChatTransientState();
                clearChatSearch();
            }
            if (routeButton.dataset.route === 'chat' && !openCharacterChat && !openGroupChat) {
                selectLatestUnreadChatTarget();
            }
            // 先收起再切换：不等聊天等页面读完数据，焦点随后由 setRoute 移到内容区
            setSidebarOpen(elements, false);
            await setRoute(routeButton.dataset.route);
            return;
        }

        const characterButton = event.target.closest('[data-select-character]');
        if (characterButton) {
            const resourceListScrollState = state.route === 'chat' ? getRouteListScrollState(chatResourceListSelector) : null;
            state.chatMode = 'character';
            localStorage.setItem('st-modern-chat-mode', 'character');
            state.selected.character = characterButton.dataset.selectCharacter;
            state.selected.chat = '';
            clearChatTransientState();
            clearChatSearch();
            if (state.route === 'chat') {
                await prepareChatForSelectedContext({ forceList: true, preferUnread: true });
                closeChatSidebarForMobileSelection();
            }
            if (state.route === 'characters' && routeModules.characters?.renderSelection?.()) {
                return;
            }
            render();
            restoreRouteListScrollState(resourceListScrollState);
            return;
        }

        const groupButton = event.target.closest('[data-select-group]');
        if (groupButton) {
            const resourceListScrollState = getGroupSelectionScrollState();
            state.chatMode = 'group';
            localStorage.setItem('st-modern-chat-mode', 'group');
            state.selected.group = groupButton.dataset.selectGroup;
            state.selected.chat = '';
            clearChatTransientState();
            clearChatSearch();
            if (state.route === 'chat') {
                await prepareChatForSelectedContext({ forceList: true, preferUnread: true });
                closeChatSidebarForMobileSelection();
            }
            render();
            restoreRouteListScrollState(resourceListScrollState);
            return;
        }

        const routeClickHandler = routeModules[state.route]?.handleClick;
        if (routeClickHandler && await routeClickHandler(event) !== false) {
            return;
        }

        // 命令面板的「在全部聊天中搜索」：先切到聊天页，再在「全部」范围里用面板里的关键词搜索
        const searchAllButton = event.target.closest('[data-command-search-all]');
        if (searchAllButton) {
            const query = searchAllButton.dataset.commandSearchAll || '';
            closePalette();
            await Promise.all([setRoute('chat'), runChatGlobalSearch(query)]);
            return;
        }

        const commandButton = event.target.closest('[data-command-route]');
        if (commandButton) {
            const select = commandButton.dataset.commandSelect;
            const id = commandButton.dataset.commandId;
            const action = commandButton.dataset.commandAction;
            const presetApi = commandButton.dataset.commandPresetApi;
            const presetName = commandButton.dataset.commandPresetName;
            if (select && id) {
                state.selected[select] = id;
                if (select === 'extension') {
                    state.extensionView = 'all';
                    localStorage.setItem('st-modern-extension-view', 'all');
                }
                if (select === 'background') {
                    state.assetTab = 'backgrounds';
                    state.backgroundFolderFilter = '';
                    state.query = '';
                    elements.search.value = '';
                    localStorage.setItem('st-modern-asset-tab', 'backgrounds');
                    const backgroundIndex = (state.backgrounds?.images || []).findIndex(background => getBackgroundFilename(background) === id);
                    if (backgroundIndex >= 0) {
                        state.backgroundVisibleCount = Math.max(state.backgroundVisibleCount, backgroundIndex + 1);
                    }
                }
                if (select === 'asset') {
                    state.assetTab = 'files';
                    state.query = '';
                    elements.search.value = '';
                    localStorage.setItem('st-modern-asset-tab', 'files');
                    const [category] = id.split(':');
                    if (category && !state.assetExpandedGroups.includes(category)) {
                        state.assetExpandedGroups = [...state.assetExpandedGroups, category];
                    }
                }
            }
            closePalette();
            await setRoute(commandButton.dataset.commandRoute);
            if (presetApi && presetName) {
                selectPreset(presetApi, presetName);
            }
            if (action) {
                startCommandAction(action);
            }
            return;
        }

        if (event.target.closest('[data-refresh]')) {
            await loadData();
        }
    }

    return {
        handleClick,
        setRoute,
    };
}
