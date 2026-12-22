// 正文和推理、附件、摘要是不同节点。只读浏览器渲染的文字，保留链接标签，不取地址。
function visibleMessageText(button, useSelection = false) {
    const article = button.closest('article.message');
    if (article.querySelector('[data-opening-message-toggle]:not(:checked)')) {
        throw new Error('请先展开开场消息。');
    }
    const body = article.querySelector(':scope > .message-body, :scope > .message-opening > .message-body');
    const visible = { checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true };
    if (!body?.checkVisibility(visible) || !body.getClientRects().length) {
        throw new Error('当前消息正文不可见。');
    }
    const selection = useSelection && window.getSelection();
    if (selection && !selection.isCollapsed) {
        if (selection.rangeCount !== 1 || !body.contains(selection.getRangeAt(0).commonAncestorContainer)) {
            throw new Error('请只选中同一条消息的可见正文，或取消选择后重试。');
        }
    }
    // innerText 会忽略 display:none，但透明或裁切的辅助文字仍可能被包含。
    for (const node of body.querySelectorAll('*')) {
        if (selection && !selection.isCollapsed && !selection.containsNode(node, true)) continue;
        if (node.getClientRects().length && (!node.checkVisibility(visible) || node.matches('.visually-hidden, [hidden], [aria-hidden="true"]'))) {
            throw new Error('正文包含不可见内容，请重新选择可见段落。');
        }
    }
    const text = selection && !selection.isCollapsed ? selection.toString() : body.innerText.trim();
    if (!text.trim()) throw new Error('没有可用的可见正文，请重新选择。');
    return text;
}

export function createChatMessageEvents(ctx) {
    const {
        state,
        render,
        showToast,
        sendModernMessage,
        stopModernGeneration,
        checkLegacyGenerationEngine,
        regenerateModernReply,
        continueModernReply,
        triggerGroupMemberModernReply,
        swipeModernMessage,
        loadAlternateGreetings,
        copyModernMessage,
        beginModernMessageDelete,
        cancelModernMessageDelete,
        confirmModernMessageDelete,
        beginModernMessageEdit,
        cancelModernMessageEdit,
        saveModernMessageEdit,
        translateModernMessage,
        toggleModernMessageTranslationView,
        clearModernMessageTranslation,
        cancelModernMessageTranslationConfirm,
        dismissModernMessageTranslationError,
    } = ctx;

    // 翻译（B3）：失败说明留在消息下面，动作抛出的前置错误（生成中、位置无效）用提示告知
    async function runTranslationAction(title, action) {
        try {
            await action();
        } catch (error) {
            state.errors.push({ key: 'translate-message', message: error.message });
            showToast(title, error.message);
            render();
        }
    }

    function openWritingDialog(button, accept) {
        const article = button.closest('article.message');
        if (!article || article.querySelector('dialog[open]')) return;
        const account = state.me;
        const chat = state.selected.chat;
        const canTransfer = () => state.loaded && !state.loading && account && state.me === account
            && !state.errors.some(error => error.key === 'me') && state.route === 'chat'
            && state.selected.chat === chat && button.isConnected;
        if (!canTransfer()) {
            showToast('无法转为作品', '请等待当前账号和聊天加载完成后重试。');
            return;
        }
        const dialog = document.createElement('dialog');
        dialog.className = 'writing-key-dialog';
        dialog.setAttribute('aria-label', '转为作品');
        dialog.innerHTML = `
            <h2 class="panel-title">转为作品</h2>
            <p>核对或编辑开篇正文。确认后进入新建作品页，不会保存或调用模型。</p>
            <textarea class="text-input" rows="8" aria-label="开篇正文" autocomplete="off"></textarea>
            <div class="row-actions">
                <button type="button" class="secondary-button">取消</button>
                <button type="button" class="primary-button">确认转为作品</button>
            </div>`;
        const input = dialog.querySelector('textarea');
        try {
            input.value = visibleMessageText(button, true);
        } catch (error) {
            showToast('无法转为作品', error.message);
            return;
        }
        dialog.addEventListener('close', () => dialog.remove());
        dialog.addEventListener('keydown', event => event.stopPropagation());
        dialog.querySelector('.secondary-button').addEventListener('click', () => dialog.close());
        /** @type {HTMLButtonElement} */
        const confirm = dialog.querySelector('.primary-button');
        input.addEventListener('input', () => { confirm.disabled = !input.value.trim(); });
        confirm.addEventListener('click', () => {
            if (!dialog.open || !dialog.isConnected) return;
            dialog.close();
            if (canTransfer()) accept(input.value);
            else showToast('无法转为作品', '账号或聊天状态已变化，请重新选择正文。');
        });
        // 随原消息一起卸载，重绘后的消息不会接收旧选段。
        article.append(dialog);
        dialog.showModal();
    }

    async function handleChatMessageClick(event) {
        const agentButton = event.target.closest('[data-chat-agent-action]');
        if (agentButton) {
            const actions = {
                agent: () => ctx.setChatAgentMode(true), ordinary: () => ctx.setChatAgentMode(false),
                send: () => ctx.sendChatAgentMessage(), retry: () => ctx.sendChatAgentMessage({ retry: true }),
                refresh: () => ctx.refreshChatAgent(), stop: () => ctx.stopChatAgent(), new: () => ctx.newChatAgentConversation(),
            };
            try { await actions[agentButton.dataset.chatAgentAction]?.(); } catch (error) { showToast('Agent 操作失败', error.message); render(); }
            return true;
        }
        if (event.target.closest('[data-send-message]')) {
            try {
                await sendModernMessage();
            } catch (error) {
                state.errors.push({ key: 'modern-send', message: error.message });
                showToast('发送失败', error.message);
                render();
            }
            return true;
        }

        if (event.target.closest('[data-stop-generation]')) {
            await stopModernGeneration();
            return true;
        }

        if (event.target.closest('[data-check-generation-engine]')) {
            try {
                await checkLegacyGenerationEngine();
            } catch (error) {
                state.errors.push({ key: 'legacy-engine-check', message: error.message });
                showToast('生成引擎检查失败', error.message);
                render();
            }
            return true;
        }

        if (event.target.closest('[data-regenerate-message]')) {
            try {
                await regenerateModernReply();
            } catch (error) {
                state.errors.push({ key: 'regenerate', message: error.message });
                showToast('重生成失败', error.message);
                render();
            }
            return true;
        }

        if (event.target.closest('[data-continue-message]')) {
            try {
                await continueModernReply();
            } catch (error) {
                state.errors.push({ key: 'continue-message', message: error.message });
                showToast('继续生成失败', error.message);
                render();
            }
            return true;
        }

        const speakMemberButton = event.target.closest('[data-speak-member]');
        if (speakMemberButton) {
            try {
                await triggerGroupMemberModernReply(speakMemberButton.dataset.speakMember);
            } catch (error) {
                state.errors.push({ key: 'group-manual-speak', message: error.message });
                showToast('生成失败', error.message);
                render();
            }
            return true;
        }

        const swipeMessageButton = event.target.closest('[data-swipe-message]');
        if (swipeMessageButton) {
            try {
                await swipeModernMessage(swipeMessageButton.dataset.swipeMessage, swipeMessageButton.dataset.swipeDirection);
            } catch (error) {
                state.errors.push({ key: 'swipe-message', message: error.message });
                showToast('候选切换失败', error.message);
                render();
            }
            return true;
        }

        if (event.target.closest('[data-load-alternate-greetings]')) {
            try {
                await loadAlternateGreetings();
            } catch (error) {
                state.errors.push({ key: 'load-alternate-greetings', message: error.message });
                showToast('载入备用开场白失败', error.message);
                render();
            }
            return true;
        }

        const confirmTranslationButton = event.target.closest('[data-confirm-message-translation]');
        if (confirmTranslationButton) {
            await runTranslationAction('翻译失败', () => translateModernMessage(confirmTranslationButton.dataset.confirmMessageTranslation, { confirmed: true }));
            return true;
        }

        if (event.target.closest('[data-cancel-message-translation]')) {
            cancelModernMessageTranslationConfirm();
            return true;
        }

        const translateButton = event.target.closest('[data-translate-message]');
        if (translateButton) {
            await runTranslationAction('翻译失败', () => translateModernMessage(translateButton.dataset.translateMessage));
            return true;
        }

        const toggleTranslationButton = event.target.closest('[data-toggle-message-translation]');
        if (toggleTranslationButton) {
            await runTranslationAction('切换原文和译文失败', async () => toggleModernMessageTranslationView(toggleTranslationButton.dataset.toggleMessageTranslation));
            return true;
        }

        const clearTranslationButton = event.target.closest('[data-clear-message-translation]');
        if (clearTranslationButton) {
            await runTranslationAction('清除译文失败', () => clearModernMessageTranslation(clearTranslationButton.dataset.clearMessageTranslation));
            return true;
        }

        const dismissTranslationErrorButton = event.target.closest('[data-dismiss-message-translation-error]');
        if (dismissTranslationErrorButton) {
            await runTranslationAction('关闭提示失败', async () => dismissModernMessageTranslationError(dismissTranslationErrorButton.dataset.dismissMessageTranslationError));
            return true;
        }

        const reviewButton = event.target.closest('[data-copy-review]');
        if (reviewButton) {
            try {
                const reviewText = visibleMessageText(reviewButton);
                await copyModernMessage(reviewButton.dataset.copyReview, { reviewText });
            } catch (error) {
                showToast('复制审稿材料失败', error.message);
            }
            return true;
        }

        const copyMessageButton = event.target.closest('[data-copy-message]');
        if (copyMessageButton) {
            try {
                await copyModernMessage(copyMessageButton.dataset.copyMessage);
            } catch (error) {
                state.errors.push({ key: 'copy-message', message: error.message });
                showToast('复制消息失败', error.message);
                render();
            }
            return true;
        }

        const deleteMessageButton = event.target.closest('[data-delete-message]');
        if (deleteMessageButton) {
            beginModernMessageDelete(deleteMessageButton.dataset.deleteMessage);
            return true;
        }

        if (event.target.closest('[data-cancel-message-delete]')) {
            cancelModernMessageDelete();
            return true;
        }

        if (event.target.closest('[data-confirm-message-delete]')) {
            try {
                await confirmModernMessageDelete();
            } catch (error) {
                state.errors.push({ key: 'delete-message', message: error.message });
                showToast('删除消息失败', error.message);
                render();
            }
            return true;
        }

        const editMessageButton = event.target.closest('[data-edit-message]');
        if (editMessageButton) {
            beginModernMessageEdit(editMessageButton.dataset.editMessage);
            return true;
        }

        if (event.target.closest('[data-cancel-edit-message]')) {
            cancelModernMessageEdit();
            return true;
        }

        if (event.target.closest('[data-save-edit-message]')) {
            try {
                await saveModernMessageEdit();
            } catch (error) {
                state.errors.push({ key: 'edit-message', message: error.message });
                showToast('保存消息失败', error.message);
                render();
            }
            return true;
        }

        return false;
    }

    return {
        handleChatMessageClick,
        openWritingDialog,
    };
}
