import { escapeHtml } from '../core/utils.js';

// execCommand 不会像键盘输入那样滚动到光标。文中插入时按相同的软换行宽度量到光标为止。
export function revealInsertion(editor) {
    const end = editor.selectionEnd;
    if (end === editor.textLength) {
        editor.scrollTop = editor.scrollHeight;
        return;
    }
    const measure = editor.cloneNode(false);
    measure.removeAttribute('data-writing-field');
    measure.style.cssText = 'position:absolute; visibility:hidden; height:0';
    measure.style.width = getComputedStyle(editor).width;
    measure.value = editor.value.slice(0, end);
    editor.after(measure);
    const height = measure.scrollHeight;
    measure.remove();
    editor.scrollTop = height - editor.clientHeight;
}

// Chromium 的 insertText 会逐段排版、派发 input。剪贴板的 insertFromPaste 已经整批处理。
export function insertManuscript(event) {
    const { currentTarget: editor, data, inputType } = event;
    if (inputType !== 'insertText' || !event.isTrusted || event.isComposing || !event.cancelable || event.defaultPrevented) return;
    const minBreaks = 64;
    if (!data || data.length < minBreaks || data.split('\n', minBreaks + 1).length <= minBreaks || data.includes('\0')) return;
    const doc = editor.ownerDocument;
    if (doc.activeElement !== editor || editor.readOnly || editor.matches(':disabled') || !navigator.userAgent.includes('Chrome/')) return;

    // 用一次原生编辑保留撤销栈和选区。正文只传转义后的纯文本，末尾空行需占位才能在重做后继续输入。
    const text = data.replace(/\r\n?/g, '\n');
    const fragment = escapeHtml(text) + (text.endsWith('\n') ? '<br>' : '');
    try {
        if (!doc.execCommand?.('insertHTML', false, fragment)) return;
    } catch {
        // 浏览器禁用该命令时保留默认输入。
        return;
    }
    event.preventDefault();
    revealInsertion(editor);
}
