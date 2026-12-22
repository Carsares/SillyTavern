import {
    chatCompletionSourceOptions,
    secretKeyByChatSource,
    worldEntryPageSize,
    worldEntryPositions,
    worldEntryRoleOptions,
    worldEntrySelectiveLogicOptions,
} from './core/constants.js';
import { createApiClient } from './core/api-client.js';
import { createBridgeReload } from './core/bridge-reload.js';
import { createInspectorItemizedActions } from './actions/inspector-itemized.js';
import { createWritingActions } from './actions/writing.js';
import { createLegacyBridge } from './core/legacy-bridge.js';
import { backgroundPageSize, createModernState } from './core/state.js';
import { getElementScrollTop, getScrollTop, restoreElementScrollTop, restoreScrollTop } from './core/scroll-state.js';
import { chatFileListSelector, chatResourceListSelector } from './routes/chat-context-events.js';
import { createCommonComponents } from './components/common.js';
import { createActionRegistry } from './shell/action-registry.js';
import { createDataLoader } from './shell/data-loader.js';
import { createFeatureSlotActions } from './shell/feature-slot-actions.js';
import { createShellElements } from './shell/elements.js';
import { bindShellEvents } from './shell/events.js';
import { createInspector } from './shell/inspector.js';
import { createQueryMatcher, createShellMetadata } from './shell/metadata.js';
import { createNav } from './shell/nav.js';
import { createPalette } from './shell/palette.js';
import { createRenderer } from './shell/renderer.js';
import { createRouter } from './shell/router.js';
import { createRouteContext } from './shell/route-context.js';
import { createRouteModules } from './shell/routes.js';
import { createTheme } from './shell/theme.js';
import { createToast } from './shell/toast.js';
import { createTopbar } from './shell/topbar.js';
import {
    escapeHtml,
    formatBytes,
    formatDate,
    formatDurationMs,
    formatNumber,
    getPersonaUrl,
    maskEndpoint,
    normalizeText,
    parsePreset,
    uniqueValues,
} from './core/utils.js';

const state = createModernState();

const apiClient = createApiClient({
    onTokenChange: token => {
        state.csrfToken = token;
    },
});
const apiFetch = apiClient.apiFetch;
const apiFetchResponse = apiClient.apiFetchResponse;
const { callLegacyBridge, subscribeProgress } = createLegacyBridge();
const bridgeReload = createBridgeReload(callLegacyBridge, { state });

const elements = createShellElements();

document.documentElement.dataset.theme = state.theme;

let dataLoader;
let shellRenderer;

const { matchesQuery } = createQueryMatcher({
    state,
    formatText: normalizeText,
});
const { showToast } = createToast({
    elements,
    escapeHtml,
});
const { setTheme } = createTheme({
    state,
    root: document.documentElement,
});

const actionRegistry = createActionRegistry({
    state,
    elements,
    apiFetch,
    apiFetchResponse,
    loadData,
    render,
    showToast,
    setTheme,
    matchesQuery,
    callLegacyBridge,
    subscribeProgress,
    bridgeReload,
});
const {
    activityActions,
    apiConnectionActions,
    assetActions,
    chatContextActions,
    chatFileActions,
    chatGenerationActions,
    chatMessageActions,
    characterActions,
    extensionActions,
    groupActions,
    personaActions,
    presetActions,
    remoteResourceActions,
    settingsActions,
    worldbookActions,
    beginCharacterCreate,
    beginGroupCreate,
    beginWorldbookCreate,
    clearChatSearch,
    clearChatTransientState,
    closeChatBackups,
    closeChatSidebarForMobileSelection,
    closeChatSidebarOverlay,
    getAssetCount,
    getAssetEntries,
    getAssetGroups,
    getBackgroundFilename,
    getCharacterAvatarUrl,
    getChatCompletionModel,
    getChatEntityAvatarUrl,
    getChatEntityName,
    getChatId,
    getChatMessageCount,
    getEntityUnreadCount,
    getGroupAvatarUrl,
    getTotalChatUnreadCount,
    getChatModeLabel,
    getExtensionFolderName,
    getPersonas,
    getPresetCount,
    getPresetGroups,
    getPresetItems,
    getRemoteResourceCount,
    getSelectedChatEntity,
    getSelectedChatList,
    isGroupChatMode,
    ensureAvailableChatMode,
    loadWorldDetail,
    prepareChatForSelectedContext,
    refreshSelectedChatUnreadState,
    selectLatestUnreadChatTarget,
    selectPreset,
    toggleChatSidebar,
} = actionRegistry;

const commonComponents = createCommonComponents({
    state,
    getCharacterAvatarUrl,
    getChatEntityAvatarUrl,
    getGroupAvatarUrl,
    getEntityUnreadCount,
});

const {
    renderInlineEmpty,
    renderKeyValue,
    renderLoading,
    renderRouteErrorBanner,
} = commonComponents;

const { getProviderInfo, getRouteCount, getRouteUnreadCount } = createShellMetadata({
    state,
    getChatCompletionModel,
    getPresetCount,
    getPersonas,
    getAssetCount,
    getRemoteResourceCount,
    getTotalChatUnreadCount,
});
const { renderNav } = createNav({ state, elements, getRouteCount, getRouteUnreadCount });
const { renderStatus } = createTopbar({ state, elements, getProviderInfo });
const { renderInspector, toggleInspector } = createInspector({
    state,
    elements,
    getPersonas,
    getPresetGroups,
    getChatEntityName,
    getChatModeLabel,
    getProviderInfo,
    getSelectedChatEntity,
    getSelectedChatList,
    isGroupChatMode,
    renderKeyValue,
});
const {
    refreshItemizedPrompt,
    refreshItemizedPromptOnInspectorOpen,
    toggleItemizedPrompt,
} = createInspectorItemizedActions({
    state,
    callLegacyBridge,
    renderInspector,
});
const { closePalette, openPalette, renderPalette } = createPalette({
    state,
    elements,
    getAssetGroups,
    getAssetEntries,
    getBackgroundFilename,
    getExtensionFolderName,
    getChatId,
    getChatMessageCount,
    getChatModeLabel,
    getPersonas,
    getPresetGroups,
    getPresetItems,
    getSelectedChatList,
    renderInlineEmpty,
});

// 聊天工具、设置页工具、输入框连接标签等界面插槽的业务动作，见 shell/feature-slot-actions.js
const featureSlotActions = createFeatureSlotActions({
    state,
    apiFetch,
    apiFetchResponse,
    loadData,
    render,
    renderInspector,
    showToast,
    callLegacyBridge,
    subscribeProgress,
    bridgeReload,
    actionRegistry,
});

const routeContext = createRouteContext({
    state,
    utils: {
        escapeHtml,
        formatBytes,
        formatDate,
        formatDurationMs,
        formatNumber,
        getPersonaUrl,
        maskEndpoint,
        parsePreset,
        uniqueValues,
    },
    components: commonComponents,
    shell: {
        getProviderInfo,
        matchesQuery,
        render,
        showToast,
        writing: createWritingActions({ apiFetch }),
    },
    activity: activityActions,
    constants: {
        chatCompletionSourceOptions,
        secretKeyByChatSource,
        worldEntryPageSize,
        worldEntryPositions,
        worldEntryRoleOptions,
        worldEntrySelectiveLogicOptions,
    },
    api: apiConnectionActions,
    assets: assetActions,
    characters: characterActions,
    chatContext: chatContextActions,
    chatFiles: chatFileActions,
    chatGeneration: chatGenerationActions,
    chatMessages: chatMessageActions,
    extensions: extensionActions,
    featureSlots: featureSlotActions,
    groups: groupActions,
    personas: personaActions,
    presets: presetActions,
    remoteResources: remoteResourceActions,
    settings: settingsActions,
    worldbooks: worldbookActions,
});

const routeModules = createRouteModules(routeContext);
const routeRenderers = Object.fromEntries(Object.entries(routeModules).map(([route, module]) => [route, module.render]));
shellRenderer = createRenderer({
    state,
    elements,
    routeRenderers,
    renderLoading,
    renderRouteErrorBanner,
    renderNav,
    renderStatus,
    renderInspector,
    renderPalette,
});
dataLoader = createDataLoader({
    state,
    apiFetch,
    render,
    showToast,
    ensureAvailableChatMode,
    prepareChatForSelectedContext,
    loadWorldDetail,
});
const { handleClick } = createRouter({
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
    getBackgroundFilename,
    beginCharacterCreate,
    beginGroupCreate,
    beginWorldbookCreate,
    selectPreset,
    toggleInspector,
    toggleChatSidebar,
    refreshItemizedPromptOnInspectorOpen,
    refreshItemizedPrompt,
    toggleItemizedPrompt,
    estimatePrompt: featureSlotActions.promptEstimate.estimatePrompt,
    estimatePromptOnInspectorOpen: featureSlotActions.promptEstimate.estimatePromptOnInspectorOpen,
    closePalette,
    closeChatSidebarForMobileSelection,
    runChatGlobalSearch: featureSlotActions.chatGlobalSearch.runChatGlobalSearch,
});

async function loadData(options) {
    return dataLoader.loadData(options);
}

function render() {
    shellRenderer.render();
}

let chatUnreadPolling = false;

// Compact per-chat signature (id, last message time, message count) stands in for a full
// JSON.stringify of every chat list; these are the only fields the unread poll reacts to,
// so the string changes exactly when a badge or the list ordering would
function buildChatListsSignature() {
    const parts = [];
    for (const contextKey of Object.keys(state.chatLists).sort()) {
        const chats = state.chatLists[contextKey];
        if (!Array.isArray(chats)) {
            continue;
        }
        parts.push(`${contextKey}#${chats.length}`);
        for (const chat of chats) {
            parts.push(`${getChatId(chat)}:${chat?.last_mes ?? ''}:${getChatMessageCount(chat)}`);
        }
    }
    return parts.join('|');
}

async function pollChatUnreadState() {
    if (!state.loaded || document.hidden || chatUnreadPolling) {
        return;
    }

    chatUnreadPolling = true;
    try {
        // Snapshot the poll-visible chat data first; an unchanged poll skips the re-render so reading isn't interrupted
        const chatListsSignature = buildChatListsSignature();
        await refreshSelectedChatUnreadState();
        if (buildChatListsSignature() === chatListsSignature) {
            return;
        }

        // render() rebuilds #content; the chat view scrolls the document AND keeps two independently
        // scrolling lists (characters + chat files), so preserve all three positions
        const documentScrollTop = getElementScrollTop(document.scrollingElement);
        const resourceListScrollTop = getScrollTop(chatResourceListSelector);
        const chatFileListScrollTop = getScrollTop(chatFileListSelector);
        render();
        restoreElementScrollTop(document.scrollingElement, documentScrollTop);
        restoreScrollTop(chatResourceListSelector, resourceListScrollTop);
        restoreScrollTop(chatFileListSelector, chatFileListScrollTop);
    } catch (error) {
        state.errors.push({ key: 'chat-unread-poll', message: error.message });
    } finally {
        chatUnreadPolling = false;
    }
}

bindShellEvents({
    state,
    elements,
    routeModules,
    backgroundPageSize,
    loadData,
    setTheme,
    render,
    renderPalette,
    closePalette,
    openPalette,
    closeChatSidebarOverlay,
    closeChatBackups,
    handleClick,
});

render();
loadData({ notify: false });
// Handle an OpenRouter OAuth callback forwarded to /modern (no-op when the params are absent)
apiConnectionActions.completeOpenRouterAuthFromUrl();
setInterval(pollChatUnreadState, 5000);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        pollChatUnreadState();
    }
});
