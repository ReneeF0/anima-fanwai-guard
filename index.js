/**
 * Anima 番外隔离 (Anima Side-Story Guard) v1.2.0
 *
 * 核心能力（完全独立插件，不改动 Anima 任何源码文件）：
 * 1. 每层 User 楼与 Char 楼的「头（顶部操作区）」和「尾（楼层底端）」均配有轻量支线隔离按钮：
 *    - 仅切换该轮（User + Char 一对楼层）的隔离状态，翻旧楼补标绝不误触连续番外模式。
 *    - 刚发完 User 番外、Char 还在生成时顺手点击 User 楼按钮，回复出来后会自动继承本轮番外标记并拦截状态更新。
 * 2. 与「折页」插件自动同排融合：
 *    - 当楼层底部存在折页底栏 (.zheye-floor-bar--bottom) 时，自动将本插件尾部控件合并进同一行，绝不占两行。
 * 3. 快速回复栏提供「番外模式」总开关（支持在管理面板中自由选择显示或隐藏）：
 *    - 开启后新对话自动标为番外并跳过状态更新；关闭后完全走正常主线，绝不拦截。
 * 4. 主线状态无缝继承 & 补标可逆：
 *    - 回到主线后，Anima 的 findBaseStatus / getIncrementalChatContext / {{ANIMA_BASE_STATUS}} / GC 状态清洗会自动跳过番外楼层，直接衔接番外前最近一层主线的 anima_data。
 *    - 回复已生成状态后才补点番外，会自动备份该楼 anima_data 再清除；解除隔离时自动还原。
 */

(function () {
    'use strict';

    if (window.__ANIMA_FANWAI_GUARD_LOADED__) return;
    window.__ANIMA_FANWAI_GUARD_LOADED__ = true;

    const VERSION = '1.2.0';
    const LOG_PREFIX = '[Anima 番外隔离]';
    const EXTRA_FLAG = 'anima_fanwai';
    const EXTRA_BACKUP = 'anima_fanwai_backup';
    const META_MODE_KEY = 'anima_fanwai_mode';
    const SETTINGS_KEY = 'anima_fanwai_guard';

    const DEFAULT_SETTINGS = {
        show_qr_button: true,
        show_banner: true,
        show_tail_button: true,
        merge_with_zheye: true,
    };

    // 平行支线图标：主干直行 + 柔和分叉至平行节点，代表「独立于主线的番外支线」
    const BRANCH_SVG = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85"
             stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="6" y1="4" x2="6" y2="20"/>
            <circle cx="6" cy="6" r="2.2"/>
            <circle cx="18" cy="10" r="2.2"/>
            <path d="M6 16c0-4.2 3.2-6 9.8-6"/>
        </svg>`;

    // 运行态缓存
    let chatHasFanwaiCache = false;
    let isGenerating = false;
    let genStartedInFanwai = false;
    let genIsSwipe = false;
    let saveChatTimer = null;
    let qrObserver = null;
    let chatObserver = null;
    let hookInstalled = false;

    // ---------------------------------------------------------
    // 1. 基础上下文与设置读写
    // ---------------------------------------------------------

    function getSTContext() {
        try {
            return window.SillyTavern?.getContext?.() || null;
        } catch (e) {
            return null;
        }
    }

    function getGlobalSettings() {
        const ctx = getSTContext();
        if (!ctx?.extensionSettings) {
            return { ...DEFAULT_SETTINGS };
        }
        if (!ctx.extensionSettings[SETTINGS_KEY]) {
            ctx.extensionSettings[SETTINGS_KEY] = { ...DEFAULT_SETTINGS };
        }
        const s = ctx.extensionSettings[SETTINGS_KEY];
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
            if (typeof s[k] === 'undefined') s[k] = v;
        }
        return s;
    }

    function saveGlobalSettings() {
        const ctx = getSTContext();
        ctx?.saveSettingsDebounced?.();
    }

    function getChat() {
        const ctx = getSTContext();
        return Array.isArray(ctx?.chat) ? ctx.chat : [];
    }

    function scheduleSaveChat() {
        if (saveChatTimer) clearTimeout(saveChatTimer);
        saveChatTimer = setTimeout(async () => {
            saveChatTimer = null;
            try {
                const ctx = getSTContext();
                if (typeof ctx?.saveChat === 'function') {
                    await ctx.saveChat();
                }
            } catch (e) {
                console.warn(LOG_PREFIX, '保存聊天记录失败:', e);
            }
        }, 200);
    }

    function notify(msg, type = 'info') {
        if (window.toastr && typeof window.toastr[type] === 'function') {
            window.toastr[type](msg, 'Anima 番外隔离', { timeOut: 2800 });
        } else {
            console.log(LOG_PREFIX, msg);
        }
    }

    // ---------------------------------------------------------
    // 2. 连续番外模式（每个聊天独立保存，默认关闭）
    // ---------------------------------------------------------

    function isFanwaiMode() {
        const ctx = getSTContext();
        if (!ctx?.chatId || !ctx?.chatMetadata) return false;
        return ctx.chatMetadata[META_MODE_KEY] === true;
    }

    async function setFanwaiMode(enabled) {
        const ctx = getSTContext();
        if (!ctx?.chatId) {
            notify('请先打开一个聊天窗口再切换番外模式', 'warning');
            return false;
        }
        if (!ctx.chatMetadata) ctx.chatMetadata = {};
        ctx.chatMetadata[META_MODE_KEY] = !!enabled;
        try {
            if (typeof ctx.saveMetadata === 'function') {
                await ctx.saveMetadata();
            }
        } catch (e) {
            console.warn(LOG_PREFIX, '保存 chatMetadata 失败:', e);
        }

        updateQrToggleButton();
        refreshModalIfOpen();

        if (enabled) {
            notify('已进入番外隔离：后续新对话将自动划入番外支线，跳过 Anima 总结与状态', 'info');
        } else {
            notify('已退出番外隔离：新对话已回归主线，状态与总结照常运行', 'success');
        }
        return true;
    }

    // ---------------------------------------------------------
    // 3. 楼层番外标记与双向配对逻辑
    // ---------------------------------------------------------

    function isUserMessage(msg) {
        if (!msg) return false;
        return msg.is_user === true || msg.role === 'user';
    }

    function isSystemMessage(msg) {
        if (!msg) return false;
        // 注意：酒馆隐藏普通 AI 楼层时也会把 is_system 设为 true，不能把隐藏楼层误判成系统提示
        if (msg.extra && (msg.extra.isSmallSys === true || msg.extra.type === 'narrator')) {
            return true;
        }
        return false;
    }

    function isFloorFanwai(mesId) {
        const idx = Number(mesId);
        if (!Number.isInteger(idx) || idx <= 0) return false;
        const chat = getChat();
        return chat[idx]?.extra?.[EXTRA_FLAG] === true;
    }

    function recomputeFanwaiCache() {
        const chat = getChat();
        let found = false;
        for (let i = 1; i < chat.length; i++) {
            if (chat[i]?.extra?.[EXTRA_FLAG] === true) {
                found = true;
                break;
            }
        }
        chatHasFanwaiCache = found;
        return found;
    }

    function setMessageExtraFlag(msg, value) {
        if (!msg) return;
        if (!msg.extra || typeof msg.extra !== 'object') {
            msg.extra = {};
        }
        if (value) {
            msg.extra[EXTRA_FLAG] = true;
        } else {
            delete msg.extra[EXTRA_FLAG];
        }
    }

    function findPairedUserIndices(chat, aiIdx) {
        const result = [];
        for (let i = aiIdx - 1; i >= 1; i--) {
            const m = chat[i];
            if (!m) continue;
            if (isSystemMessage(m)) continue;
            if (isUserMessage(m)) {
                result.unshift(i);
            } else {
                break;
            }
        }
        return result;
    }

    function findPairedAiIndex(chat, userIdx) {
        for (let i = userIdx + 1; i < chat.length; i++) {
            const m = chat[i];
            if (!m || isSystemMessage(m)) continue;
            if (isUserMessage(m)) continue;
            return i;
        }
        return -1;
    }

    function findContiguousUserIndices(chat, userIdx) {
        const indices = [];
        let start = userIdx;
        while (start - 1 >= 1) {
            const prev = chat[start - 1];
            if (!prev || isSystemMessage(prev)) {
                start--;
                continue;
            }
            if (isUserMessage(prev)) {
                start--;
            } else {
                break;
            }
        }
        for (let i = start; i < chat.length; i++) {
            const m = chat[i];
            if (!m || isSystemMessage(m)) continue;
            if (isUserMessage(m)) {
                indices.push(i);
            } else {
                break;
            }
        }
        return indices.length > 0 ? indices : [userIdx];
    }

    function cancelActiveAnimaCountdown() {
        const cancelBtn = document.getElementById('anima-btn-cancel');
        if (cancelBtn) {
            cancelBtn.click();
            console.log(LOG_PREFIX, '已自动取消当前 Anima 状态更新倒计时');
        }
    }

    async function backupAndClearFloorStatus(aiIdx) {
        const chat = getChat();
        const msg = chat[aiIdx];
        if (!msg || !window.TavernHelper) return false;

        let hadStatus = false;
        try {
            const getVars = window.TavernHelper.__afwOrigGetVariables || window.TavernHelper.getVariables;
            const vars = getVars.call(window.TavernHelper, {
                type: 'message',
                message_id: aiIdx,
            });

            if (vars && vars.anima_data && Object.keys(vars.anima_data).length > 0) {
                hadStatus = true;
                const rawMes = msg.mes || '';
                const tagRegex = /[\r\n]*\{\{ANIMA_STATUS::\d+\}\}/g;
                const hadTag = tagRegex.test(rawMes);

                if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
                msg.extra[EXTRA_BACKUP] = {
                    anima_data: structuredClone(vars.anima_data),
                    had_tag: hadTag,
                };

                const cleanVars = { ...vars };
                delete cleanVars.anima_data;

                if (typeof window.TavernHelper.replaceVariables === 'function') {
                    await window.TavernHelper.replaceVariables(cleanVars, {
                        type: 'message',
                        message_id: aiIdx,
                    });
                } else if (typeof window.TavernHelper.deleteVariable === 'function') {
                    await window.TavernHelper.deleteVariable('anima_data', {
                        type: 'message',
                        message_id: aiIdx,
                    });
                }

                if (hadTag && typeof window.TavernHelper.setChatMessages === 'function') {
                    const cleanedMes = rawMes.replace(tagRegex, '').trimEnd();
                    await window.TavernHelper.setChatMessages(
                        [{ message_id: aiIdx, message: cleanedMes }],
                        { refresh: 'affected' },
                    );
                }

                window.dispatchEvent(
                    new CustomEvent('anima:status_updated', {
                        detail: { msgId: aiIdx, reason: 'fanwai_cleared' },
                    }),
                );
                console.log(LOG_PREFIX, `已备份并清除楼层 #${aiIdx} 的 anima_data`);
            }
        } catch (e) {
            console.warn(LOG_PREFIX, `清除楼层 #${aiIdx} 状态变量时出错:`, e);
        }
        return hadStatus;
    }

    async function restoreFloorStatusFromBackup(aiIdx) {
        const chat = getChat();
        const msg = chat[aiIdx];
        const backup = msg?.extra?.[EXTRA_BACKUP];
        if (!backup || !window.TavernHelper) return false;

        try {
            if (backup.anima_data && typeof window.TavernHelper.updateVariablesWith === 'function') {
                await window.TavernHelper.updateVariablesWith(
                    (variables) => {
                        variables.anima_data = structuredClone(backup.anima_data);
                        return variables;
                    },
                    { type: 'message', message_id: aiIdx },
                );
            }

            if (backup.had_tag && typeof window.TavernHelper.setChatMessages === 'function') {
                const rawMes = msg.mes || '';
                if (!/\{\{ANIMA_STATUS::\d+\}\}/.test(rawMes)) {
                    await window.TavernHelper.setChatMessages(
                        [{ message_id: aiIdx, message: `${rawMes.trimEnd()}\n\n{{ANIMA_STATUS::${aiIdx}}}` }],
                        { refresh: 'affected' },
                    );
                }
            }

            delete msg.extra[EXTRA_BACKUP];

            window.dispatchEvent(
                new CustomEvent('anima:status_updated', {
                    detail: { msgId: aiIdx, reason: 'fanwai_restored' },
                }),
            );
            console.log(LOG_PREFIX, `已还原楼层 #${aiIdx} 的 anima_data`);
            return true;
        } catch (e) {
            console.warn(LOG_PREFIX, `还原楼层 #${aiIdx} 状态变量失败:`, e);
            return false;
        }
    }

    function hasLaterMainStatusFloor(aiIdx) {
        if (!window.TavernHelper) return false;
        const chat = getChat();
        const getVars = window.TavernHelper.__afwOrigGetVariables || window.TavernHelper.getVariables;
        for (let i = aiIdx + 1; i < chat.length; i++) {
            const m = chat[i];
            if (!m || isUserMessage(m) || isSystemMessage(m)) continue;
            if (isFloorFanwai(i)) continue;
            try {
                const v = getVars.call(window.TavernHelper, { type: 'message', message_id: i });
                if (v && v.anima_data && Object.keys(v.anima_data).length > 0) {
                    return true;
                }
            } catch (e) {}
        }
        return false;
    }

    async function toggleRoundFanwai(aiIdx, targetState = null) {
        const chat = getChat();
        const aiMsg = chat[aiIdx];
        if (!aiMsg || aiIdx <= 0) return;

        const nextState = targetState !== null ? !!targetState : !isFloorFanwai(aiIdx);
        const userIndices = findPairedUserIndices(chat, aiIdx);

        setMessageExtraFlag(aiMsg, nextState);
        for (const uIdx of userIndices) {
            setMessageExtraFlag(chat[uIdx], nextState);
        }

        recomputeFanwaiCache();

        const rangeLabel = userIndices.length > 0
            ? `#${userIndices[0]}–#${aiIdx}`
            : `#${aiIdx}`;

        if (nextState) {
            if (aiIdx === chat.length - 1) {
                cancelActiveAnimaCountdown();
            }
            const cleared = await backupAndClearFloorStatus(aiIdx);
            scheduleSaveChat();
            renderFloorDecorations(aiIdx);
            userIndices.forEach((u) => renderFloorDecorations(u));
            refreshModalIfOpen();

            if (cleared && hasLaterMainStatusFloor(aiIdx)) {
                notify(`已将 ${rangeLabel} 划入番外支线并备份清除状态；若后续主线楼层受影响，可手动刷新一次状态`, 'info');
            } else if (cleared) {
                notify(`已将 ${rangeLabel} 划入番外支线并清除本楼状态，下次主线将自动续接番外前状态`, 'success');
            } else {
                notify(`已将 ${rangeLabel} 划入番外支线，Anima 将跳过此轮`, 'success');
            }
        } else {
            const restored = await restoreFloorStatusFromBackup(aiIdx);
            scheduleSaveChat();
            renderFloorDecorations(aiIdx);
            userIndices.forEach((u) => renderFloorDecorations(u));
            refreshModalIfOpen();

            if (restored) {
                notify(`已将 ${rangeLabel} 解除隔离并还原原有状态数据`, 'success');
            } else {
                notify(`已将 ${rangeLabel} 解除隔离，重新纳入主线记录`, 'success');
            }
        }
    }

    async function toggleFromUserFloor(userIdx, targetState = null) {
        const chat = getChat();
        const msg = chat[userIdx];
        if (!msg || userIdx <= 0 || !isUserMessage(msg)) return;

        const nextState = targetState !== null ? !!targetState : !isFloorFanwai(userIdx);
        const pairedAiIdx = findPairedAiIndex(chat, userIdx);

        if (pairedAiIdx !== -1) {
            await toggleRoundFanwai(pairedAiIdx, nextState);
            return;
        }

        const userGroup = findContiguousUserIndices(chat, userIdx);
        for (const uIdx of userGroup) {
            setMessageExtraFlag(chat[uIdx], nextState);
        }
        recomputeFanwaiCache();
        scheduleSaveChat();
        userGroup.forEach((u) => renderFloorDecorations(u));
        refreshModalIfOpen();

        const label = userGroup.length > 1
            ? `#${userGroup[0]}–#${userGroup[userGroup.length - 1]}`
            : `#${userIdx}`;

        if (nextState) {
            notify(`已将 ${label} 划入番外支线，本轮生成完成后将自动跳过记忆与状态`, 'success');
        } else {
            notify(`已将 ${label} 解除番外隔离`, 'info');
        }
    }

    // ---------------------------------------------------------
    // 4. 核心拦截层：Hook window.TavernHelper（无侵入适配 Anima）
    // ---------------------------------------------------------

    function detectAnimaCaller(stack) {
        if (!stack) return null;

        if (/status_logic\.js/i.test(stack)) {
            if (/handleStatusUpdate/i.test(stack)) return 'status_auto';
            if (/findBaseStatus/i.test(stack)) return 'status_base';
            if (/getTargetAIFloor/i.test(stack)) return 'status_target';
            if (/getIncrementalChatContext/i.test(stack)) return 'status_inc';
            if (/getCleanedContextForGC/i.test(stack)) return 'status_gc';
            if (/buildGCPayload/i.test(stack)) return 'status_gc_target';
            return null;
        }

        if (/summary_logic\.js/i.test(stack)) {
            if (/runSummarizationTask/i.test(stack)) return 'summary_run';
            return null;
        }

        if (/summary\.js/i.test(stack)) {
            if (/previewSummary/i.test(stack)) return 'summary_preview';
            return null;
        }

        if (/constructRagQuery|constructBm25Query/i.test(stack)) {
            return 'rag_query';
        }

        return null;
    }

    function findLatestMainStatusFloorId(origGetVariables) {
        const chat = getChat();
        for (let i = chat.length - 1; i >= 0; i--) {
            const m = chat[i];
            if (!m || isUserMessage(m) || isSystemMessage(m)) continue;
            if (isFloorFanwai(i)) continue;
            try {
                const vars = origGetVariables.call(window.TavernHelper, {
                    type: 'message',
                    message_id: i,
                });
                if (vars && vars.anima_data && Object.keys(vars.anima_data).length > 0) {
                    return i;
                }
            } catch (e) {}
        }
        return -1;
    }

    function installTavernHelperHook() {
        const helper = window.TavernHelper;
        if (!helper || typeof helper.getChatMessages !== 'function') return false;
        if (helper.__afwHooked) {
            hookInstalled = true;
            return true;
        }

        const origGetChatMessages = helper.getChatMessages.bind(helper);
        const origGetVariables = typeof helper.getVariables === 'function'
            ? helper.getVariables.bind(helper)
            : null;

        helper.__afwOrigGetChatMessages = origGetChatMessages;
        if (origGetVariables) helper.__afwOrigGetVariables = origGetVariables;

        helper.getChatMessages = function (...args) {
            if (!chatHasFanwaiCache) {
                return origGetChatMessages(...args);
            }

            const stack = new Error().stack || '';
            const caller = detectAnimaCaller(stack);
            if (!caller) {
                return origGetChatMessages(...args);
            }

            const res = origGetChatMessages(...args);
            if (!Array.isArray(res) || res.length === 0) {
                return res;
            }

            if (caller === 'status_auto') {
                if (args[0] === -1 && isFloorFanwai(res[0]?.message_id)) {
                    console.log(LOG_PREFIX, `已拦截番外楼层 #${res[0].message_id} 的自动状态更新`);
                    return [];
                }
                return res;
            }

            if (caller === 'status_base') {
                return res.map((m) =>
                    isFloorFanwai(m.message_id)
                        ? { ...m, is_user: true, role: 'user' }
                        : m,
                );
            }

            if (caller === 'summary_run') {
                const range = args[0];
                const opts = args[1];
                const isRangeContentFetch =
                    typeof range === 'string' &&
                    /^\d+-\d+$/.test(range) &&
                    opts &&
                    opts.include_swipes === false &&
                    !opts.hide_state;

                if (!isRangeContentFetch) {
                    return res;
                }

                const filtered = res.filter((m) => !isFloorFanwai(m.message_id));
                if (filtered.length !== res.length) {
                    console.log(
                        LOG_PREFIX,
                        `总结区间 ${range} 已排除 ${res.length - filtered.length} 条番外楼层`,
                    );
                }

                if (filtered.length === 0) {
                    return [{ ...res[0], message: '' }];
                }
                return filtered;
            }

            const filtered = res.filter((m) => !isFloorFanwai(m.message_id));
            if (filtered.length !== res.length) {
                console.log(
                    LOG_PREFIX,
                    `[${caller}] 已过滤 ${res.length - filtered.length} 条番外楼层`,
                );
            }
            return filtered;
        };

        if (origGetVariables) {
            helper.getVariables = function (...args) {
                if (!chatHasFanwaiCache) {
                    return origGetVariables(...args);
                }

                const opt = args[0];
                if (opt && opt.type === 'message' && opt.message_id === 'latest') {
                    const stack = new Error().stack || '';
                    if (/status_logic\.js/i.test(stack)) {
                        const chat = getChat();
                        const lastIdx = chat.length - 1;
                        if (lastIdx > 0 && isFloorFanwai(lastIdx)) {
                            const mainId = findLatestMainStatusFloorId(origGetVariables);
                            if (mainId !== -1) {
                                return origGetVariables({ ...opt, message_id: mainId });
                            }
                        }
                    }
                }

                return origGetVariables(...args);
            };
        }

        helper.__afwHooked = true;
        hookInstalled = true;
        console.log(LOG_PREFIX, 'TavernHelper 拦截层挂载成功');
        return true;
    }

    // ---------------------------------------------------------
    // 5. UI 挂载：快速回复栏「番外模式」总开关（可自由隐藏）
    // ---------------------------------------------------------

    function createQrToggleButton() {
        const btn = document.createElement('div');
        btn.id = 'anima-fanwai-qr-btn';
        btn.className = 'qr--button menu_button interactable';
        btn.setAttribute('role', 'button');
        btn.setAttribute('tabindex', '0');
        btn.innerHTML = `<span class="afw-qr-icon">${BRANCH_SVG}</span><span class="afw-label">番外模式</span><span class="afw-dot"></span>`;

        const handleToggle = (e) => {
            e.preventDefault();
            e.stopPropagation();
            void setFanwaiMode(!isFanwaiMode());
        };

        btn.addEventListener('click', handleToggle);
        btn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') handleToggle(e);
        });
        return btn;
    }

    function updateQrToggleButton() {
        const btn = document.getElementById('anima-fanwai-qr-btn');
        if (!btn) return;
        const active = isFanwaiMode();
        btn.classList.toggle('is-active', active);
        const label = btn.querySelector('.afw-label');
        if (label) {
            label.textContent = active ? '番外隔离中' : '番外模式';
        }
        btn.title = active
            ? '连续番外隔离已开启，点击退出并回到主线记录'
            : '开启连续番外隔离，后续新对话将自动跳过 Anima 记忆与状态';
    }

    function ensureQrToggleMounted() {
        const settings = getGlobalSettings();
        const existingBtn = document.getElementById('anima-fanwai-qr-btn');
        const existingFallback = document.getElementById('anima-fanwai-fallback-bar');

        if (settings.show_qr_button === false) {
            if (existingBtn) existingBtn.remove();
            if (existingFallback) existingFallback.remove();
            return;
        }

        const qrBar = document.getElementById('qr--bar');
        const qrVisible = qrBar && window.getComputedStyle(qrBar).display !== 'none';

        let btn = existingBtn;
        if (!btn) {
            btn = createQrToggleButton();
        }

        if (qrVisible) {
            const targetContainer = qrBar.querySelector('.qr--buttons') || qrBar;
            if (btn.parentElement !== targetContainer) {
                targetContainer.appendChild(btn);
            }
            if (existingFallback) existingFallback.remove();
        } else {
            const sendForm = document.getElementById('send_form');
            if (sendForm) {
                let fallbackBar = existingFallback;
                if (!fallbackBar) {
                    fallbackBar = document.createElement('div');
                    fallbackBar.id = 'anima-fanwai-fallback-bar';
                    sendForm.insertBefore(fallbackBar, sendForm.firstChild);
                }
                if (btn.parentElement !== fallbackBar) {
                    fallbackBar.appendChild(btn);
                }
            }
        }

        updateQrToggleButton();
    }

    function setupQrObserver() {
        if (qrObserver) qrObserver.disconnect();
        const sendForm = document.getElementById('send_form');
        if (!sendForm) return;

        let debounce = null;
        qrObserver = new MutationObserver(() => {
            if (debounce) clearTimeout(debounce);
            debounce = setTimeout(() => {
                ensureQrToggleMounted();
            }, 150);
        });
        qrObserver.observe(sendForm, { childList: true, subtree: true });
    }

    // ---------------------------------------------------------
    // 6. UI 挂载：每层楼头尾双按钮 + 「折页」同排自动融合
    // ---------------------------------------------------------

    function buildTailSlotContent(slot, idx, isUser, marked, settings, chat) {
        const useBanner = marked && !isUser && settings.show_banner !== false;
        slot.classList.toggle('is-banner', useBanner);

        if (useBanner) {
            const userIndices = findPairedUserIndices(chat, idx).filter((u) => isFloorFanwai(u));
            const rangeText = userIndices.length > 0 ? `#${userIndices[0]}–#${idx}` : `#${idx}`;

            let banner = slot.querySelector('.anima-fw-banner');
            if (!banner) {
                slot.innerHTML = `
                    <div class="anima-fw-banner">
                        <div class="anima-fw-banner-left">
                            <span class="anima-fw-banner-icon">${BRANCH_SVG}</span>
                            <span class="anima-fw-banner-text"></span>
                        </div>
                        <button type="button" class="anima-fw-restore-btn">回主线</button>
                    </div>
                `;
                banner = slot.querySelector('.anima-fw-banner');
                banner.querySelector('.anima-fw-restore-btn').addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const curId = Number(slot.closest('.mes')?.getAttribute('mesid'));
                    if (Number.isInteger(curId) && curId > 0) {
                        void toggleRoundFanwai(curId, false);
                    }
                });
            }
            const textEl = banner.querySelector('.anima-fw-banner-text');
            if (textEl) {
                textEl.innerHTML = `<strong>番外支线 ${rangeText}</strong> · 已从 Anima 隔离`;
            }
        } else {
            let tailBtn = slot.querySelector('.anima-fw-tail-btn');
            if (!tailBtn) {
                slot.innerHTML = `
                    <button type="button" class="anima-fw-tail-btn">
                        ${BRANCH_SVG}
                        <span class="anima-fw-tail-label"></span>
                    </button>
                `;
                tailBtn = slot.querySelector('.anima-fw-tail-btn');
                tailBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const curId = Number(slot.closest('.mes')?.getAttribute('mesid'));
                    if (!Number.isInteger(curId) || curId <= 0) return;
                    const curMsg = getChat()[curId];
                    if (isUserMessage(curMsg)) {
                        void toggleFromUserFloor(curId);
                    } else {
                        void toggleRoundFanwai(curId);
                    }
                });
            }
            tailBtn.classList.toggle('is-active', marked);
            const labelEl = tailBtn.querySelector('.anima-fw-tail-label');
            if (labelEl) {
                labelEl.textContent = marked ? '已隔离 · 回主线' : '番外隔离';
            }
            tailBtn.title = marked
                ? '解除本轮番外隔离，重新纳入 Anima 主线记录'
                : '将本轮划入番外支线，Anima 跳过此轮记忆与状态';
        }
    }

    function cleanupTailFromElement(mesEl) {
        const ownTail = mesEl.querySelector('.anima-fw-tail');
        if (ownTail) ownTail.remove();

        const zheyeBar = mesEl.querySelector('.zheye-floor-bar--bottom');
        if (zheyeBar) {
            const slot = zheyeBar.querySelector(':scope > .anima-fw-inline-slot');
            if (slot) slot.remove();
            zheyeBar.classList.remove('anima-fw-cohost');
        }
    }

    function renderFloorDecorations(mesId) {
        const idx = Number(mesId);
        if (!Number.isInteger(idx) || idx <= 0) return;

        const mesEl = document.querySelector(`#chat .mes[mesid="${idx}"]`);
        if (!mesEl) return;

        const chat = getChat();
        const msg = chat[idx];
        if (!msg || isSystemMessage(msg)) return;

        const isUser = isUserMessage(msg);
        const marked = isFloorFanwai(idx);
        const settings = getGlobalSettings();

        mesEl.classList.toggle('anima-fw-marked', marked);

        // --- A. 头部按钮：User 与 Char 楼层的 .mes_buttons 内均挂载 ---
        const btnBox = mesEl.querySelector('.mes_buttons');
        if (btnBox) {
            let headBtn = btnBox.querySelector('.anima-fw-floor-btn');
            if (!headBtn) {
                headBtn = document.createElement('div');
                headBtn.className = 'mes_button anima-fw-floor-btn interactable';
                headBtn.setAttribute('role', 'button');
                headBtn.setAttribute('tabindex', '0');
                headBtn.innerHTML = BRANCH_SVG;
                headBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const curId = Number(headBtn.closest('.mes')?.getAttribute('mesid'));
                    if (!Number.isInteger(curId) || curId <= 0) return;
                    const curMsg = getChat()[curId];
                    if (isUserMessage(curMsg)) {
                        void toggleFromUserFloor(curId);
                    } else {
                        void toggleRoundFanwai(curId);
                    }
                });
                const editBtn = btnBox.querySelector('.mes_edit');
                if (editBtn) {
                    btnBox.insertBefore(headBtn, editBtn);
                } else {
                    btnBox.appendChild(headBtn);
                }
            }
            headBtn.classList.toggle('is-active', marked);
            headBtn.title = marked
                ? '移出番外支线，重新纳入主线记录'
                : '将本轮划入番外支线（Anima 跳过记录）';
        }

        // --- B. User 名字旁微型支线印记（仅标记时显示） ---
        if (isUser) {
            const nameBox =
                mesEl.querySelector('.ch_name .flex-container') ||
                mesEl.querySelector('.name_text')?.parentElement;
            let pill = mesEl.querySelector('.anima-fw-user-pill');

            if (marked) {
                if (!pill && nameBox) {
                    pill = document.createElement('span');
                    pill.className = 'anima-fw-user-pill';
                    pill.title = '本轮已隔离为番外支线，点击解除';
                    pill.innerHTML = `${BRANCH_SVG}<span>番外</span>`;
                    pill.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const curId = Number(pill.closest('.mes')?.getAttribute('mesid'));
                        if (Number.isInteger(curId) && curId > 0) {
                            void toggleFromUserFloor(curId);
                        }
                    });
                    nameBox.appendChild(pill);
                }
            } else if (pill) {
                pill.remove();
            }
        }

        // --- C. 尾部控件：若存在「折页」底栏且开启合并，则直接共处一行；否则独立挂于楼底 ---
        const mesBlock = mesEl.querySelector('.mes_block');
        if (!mesBlock) return;

        const shouldShowTail =
            settings.show_tail_button !== false ||
            (marked && !isUser && settings.show_banner !== false);

        if (!shouldShowTail) {
            cleanupTailFromElement(mesEl);
            return;
        }

        const zheyeBar = settings.merge_with_zheye !== false
            ? mesEl.querySelector('.zheye-floor-bar--bottom')
            : null;

        if (zheyeBar) {
            // 与「折页」底栏同排融合：移除独立行容器，把本插件槽位放入 .zheye-floor-bar--bottom 左侧
            const ownTail = mesEl.querySelector('.anima-fw-tail');
            if (ownTail) ownTail.remove();

            zheyeBar.classList.add('anima-fw-cohost');
            let slot = zheyeBar.querySelector(':scope > .anima-fw-inline-slot');
            if (!slot) {
                slot = document.createElement('span');
                slot.className = 'anima-fw-inline-slot';
                zheyeBar.insertBefore(slot, zheyeBar.firstChild);
            } else if (zheyeBar.firstElementChild !== slot) {
                zheyeBar.insertBefore(slot, zheyeBar.firstChild);
            }
            buildTailSlotContent(slot, idx, isUser, marked, settings, chat);
        } else {
            // 清理此前若合并进折页底栏的残留（例如用户关掉了同排合并开关）
            const existingZheye = mesEl.querySelector('.zheye-floor-bar--bottom');
            if (existingZheye) {
                const oldSlot = existingZheye.querySelector(':scope > .anima-fw-inline-slot');
                if (oldSlot) oldSlot.remove();
                existingZheye.classList.remove('anima-fw-cohost');
            }

            let tailWrap = mesBlock.querySelector(':scope > .anima-fw-tail');
            if (!tailWrap) {
                tailWrap = document.createElement('div');
                tailWrap.className = 'anima-fw-tail';
                mesBlock.appendChild(tailWrap);
            } else if (mesBlock.lastElementChild !== tailWrap) {
                mesBlock.appendChild(tailWrap);
            }

            let slot = tailWrap.querySelector(':scope > .anima-fw-inline-slot');
            if (!slot) {
                slot = document.createElement('span');
                slot.className = 'anima-fw-inline-slot';
                tailWrap.innerHTML = '';
                tailWrap.appendChild(slot);
            }
            buildTailSlotContent(slot, idx, isUser, marked, settings, chat);
        }
    }

    function renderAllVisibleFloors() {
        const nodes = document.querySelectorAll('#chat .mes[mesid]');
        nodes.forEach((node) => {
            const id = Number(node.getAttribute('mesid'));
            if (Number.isInteger(id) && id > 0) {
                renderFloorDecorations(id);
            }
        });
    }

    function isOwnInjectedNode(node) {
        if (!(node instanceof Element)) return false;
        const cls = node.className;
        return typeof cls === 'string' && cls.includes('anima-fw-');
    }

    function setupChatObserver() {
        if (chatObserver) chatObserver.disconnect();
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;

        let pendingIds = new Set();
        let fullRefresh = false;
        let rafScheduled = false;

        chatObserver = new MutationObserver((mutations) => {
            for (const m of mutations) {
                // 跳过正文流式输出容器内部变化，保证移动端零开销
                if (m.target instanceof Element && m.target.closest('.mes_text')) {
                    continue;
                }
                for (const node of m.addedNodes) {
                    if (!(node instanceof Element) || isOwnInjectedNode(node)) continue;
                    if (node.classList.contains('mes')) {
                        const id = Number(node.getAttribute('mesid'));
                        if (Number.isInteger(id) && id > 0) pendingIds.add(id);
                        else fullRefresh = true;
                    } else if (
                        node.classList.contains('zheye-floor-bar') ||
                        node.querySelector?.('.zheye-floor-bar--bottom')
                    ) {
                        const mes = node.closest('.mes');
                        const id = Number(mes?.getAttribute('mesid'));
                        if (Number.isInteger(id) && id > 0) pendingIds.add(id);
                        else fullRefresh = true;
                    }
                }
            }

            if ((!fullRefresh && pendingIds.size === 0) || rafScheduled) return;
            rafScheduled = true;
            requestAnimationFrame(() => {
                rafScheduled = false;
                if (fullRefresh) {
                    fullRefresh = false;
                    pendingIds.clear();
                    renderAllVisibleFloors();
                } else {
                    const ids = Array.from(pendingIds);
                    pendingIds.clear();
                    ids.forEach((id) => renderFloorDecorations(id));
                }
            });
        });

        chatObserver.observe(chatEl, { childList: true, subtree: true });
    }

    // ---------------------------------------------------------
    // 7. 扩展菜单入口与管理弹窗
    // ---------------------------------------------------------

    function addExtensionsMenuEntry() {
        const menu = document.getElementById('extensionsMenu');
        if (!menu) {
            setTimeout(addExtensionsMenuEntry, 600);
            return;
        }
        if (document.getElementById('anima-fw-menu-btn')) return;

        const container = document.createElement('div');
        container.className = 'extension_container interactable';
        container.innerHTML = `
            <div id="anima-fw-menu-btn" class="list-group-item flex-container flexGap5 interactable" title="Anima 番外隔离管理">
                <div class="fa-fw fa-solid fa-code-branch extensionsMenuExtensionButton" style="color: #7d92ca;"></div>
                <span>Anima 番外隔离</span>
            </div>
        `;
        container.addEventListener('click', () => openManagerModal());
        menu.appendChild(container);
    }

    function ensureModalDOM() {
        let mask = document.getElementById('anima-fw-modal-mask');
        if (mask) return mask;

        mask = document.createElement('div');
        mask.id = 'anima-fw-modal-mask';
        mask.className = 'afw-hidden';
        mask.innerHTML = `
            <div class="afw-modal" role="dialog" aria-label="Anima 番外隔离">
                <div class="afw-modal-head">
                    <div class="afw-modal-title-wrap">
                        <span class="afw-modal-title-icon">${BRANCH_SVG}</span>
                        <span class="afw-modal-title">Anima 番外隔离</span>
                        <span class="afw-modal-ver">v${VERSION}</span>
                    </div>
                    <button type="button" class="afw-modal-close" title="关闭">&times;</button>
                </div>
                <div class="afw-modal-body" id="anima-fw-modal-body"></div>
            </div>
        `;

        mask.addEventListener('click', (e) => {
            if (e.target === mask) mask.classList.add('afw-hidden');
        });
        mask.querySelector('.afw-modal-close').addEventListener('click', () => {
            mask.classList.add('afw-hidden');
        });
        document.body.appendChild(mask);
        return mask;
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function renderModalContent() {
        const body = document.getElementById('anima-fw-modal-body');
        if (!body) return;

        const ctx = getSTContext();
        const chat = getChat();
        const modeOn = isFanwaiMode();
        const settings = getGlobalSettings();

        const rounds = [];
        const coveredUsers = new Set();

        for (let i = 1; i < chat.length; i++) {
            const m = chat[i];
            if (!m || !isFloorFanwai(i)) continue;
            if (!isUserMessage(m) && !isSystemMessage(m)) {
                const uList = findPairedUserIndices(chat, i).filter((u) => isFloorFanwai(u));
                uList.forEach((u) => coveredUsers.add(u));
                const label = uList.length > 0 ? `#${uList[0]}–#${i}` : `#${i}`;
                const snippet = (m.mes || '').replace(/\s+/g, ' ').slice(0, 60);
                rounds.push({ type: 'round', id: i, label, snippet });
            }
        }
        for (let i = 1; i < chat.length; i++) {
            const m = chat[i];
            if (!m || !isFloorFanwai(i) || coveredUsers.has(i)) continue;
            if (isUserMessage(m)) {
                const snippet = (m.mes || '').replace(/\s+/g, ' ').slice(0, 60);
                rounds.push({ type: 'user', id: i, label: `#${i} (User)`, snippet });
            }
        }
        rounds.sort((a, b) => b.id - a.id);

        const listHtml = rounds.length === 0
            ? `<div class="afw-desc" style="text-align:center; padding:12px 0;">当前聊天暂无已隔离的番外支线</div>`
            : rounds.map((r) => `
                <div class="afw-list-item">
                    <div class="afw-list-main" data-jump="${r.id}" title="定位至该楼层">
                        <div class="afw-list-title">${escapeHtml(r.label)}</div>
                        <div class="afw-list-snippet">${escapeHtml(r.snippet || '(空内容)')}</div>
                    </div>
                    <button type="button" class="afw-btn" data-restore-type="${r.type}" data-restore-id="${r.id}">回主线</button>
                </div>
            `).join('');

        const renderSwitch = (id, checked) => `
            <label class="afw-switch">
                <input type="checkbox" id="${id}" ${checked ? 'checked' : ''} />
                <span class="afw-switch-track"></span>
            </label>
        `;

        body.innerHTML = `
            <div class="afw-section-label">当前会话</div>
            <div class="afw-card">
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">连续番外隔离</span>
                        <span class="afw-desc">开启后新对话自动归入番外支线；关闭后照常计入主线记忆与状态</span>
                    </div>
                    <button type="button" id="afw-modal-toggle-mode" class="afw-btn ${modeOn ? 'afw-btn-primary' : ''}">
                        ${modeOn ? '番外隔离中' : '番外模式'}
                    </button>
                </div>
            </div>

            <div class="afw-section-label">界面与排版</div>
            <div class="afw-card">
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">快速回复栏快捷开关</span>
                        <span class="afw-desc">在输入框上方显示「番外模式」胶囊按钮</span>
                    </div>
                    ${renderSwitch('afw-modal-show-qr', settings.show_qr_button !== false)}
                </div>
                <div class="afw-divider"></div>
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">楼层底部显示尾部按钮</span>
                        <span class="afw-desc">User 与 Char 头尾双触点，读完长回复无需翻回楼顶</span>
                    </div>
                    ${renderSwitch('afw-modal-show-tail', settings.show_tail_button !== false)}
                </div>
                <div class="afw-divider"></div>
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">与「折页」楼底按钮同排合并</span>
                        <span class="afw-desc">同时启用折页插件时自动合并至同一行，不占两行高度</span>
                    </div>
                    ${renderSwitch('afw-modal-merge-zheye', settings.merge_with_zheye !== false)}
                </div>
                <div class="afw-divider"></div>
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">AI 番外楼底显示支线提示条</span>
                        <span class="afw-desc">关闭后统一使用极简胶囊按钮</span>
                    </div>
                    ${renderSwitch('afw-modal-show-banner', settings.show_banner !== false)}
                </div>
            </div>

            <div class="afw-section-label">运行状态</div>
            <div class="afw-card">
                <div class="afw-row">
                    <span class="afw-row-title">Anima 拦截层</span>
                    <span class="afw-pill-status ${hookInstalled ? 'afw-status-ok' : 'afw-status-warn'}">
                        ${hookInstalled ? '已挂载' : '等待酒馆助手'}
                    </span>
                </div>
                <div class="afw-desc">
                    覆盖范围：自动/手动总结、总结预览、自动状态更新、状态基准继承、增量上下文、GC 状态清洗、RAG/BM25 检索词。
                </div>
            </div>

            <div class="afw-section-label">已隔离支线 (${rounds.length})</div>
            <div class="afw-card">
                ${rounds.length > 0 ? `
                <div class="afw-row">
                    <span class="afw-desc">点击条目可快速跳转定位</span>
                    <button type="button" id="afw-modal-clear-all" class="afw-btn afw-btn-danger">全部回主线</button>
                </div>` : ''}
                <div class="afw-list">${listHtml}</div>
            </div>
        `;

        body.querySelector('#afw-modal-toggle-mode')?.addEventListener('click', () => {
            if (!ctx?.chatId) {
                notify('请先打开一个聊天窗口', 'warning');
                return;
            }
            void setFanwaiMode(!isFanwaiMode());
        });

        body.querySelector('#afw-modal-show-qr')?.addEventListener('change', (e) => {
            settings.show_qr_button = !!e.target.checked;
            saveGlobalSettings();
            ensureQrToggleMounted();
        });

        body.querySelector('#afw-modal-show-tail')?.addEventListener('change', (e) => {
            settings.show_tail_button = !!e.target.checked;
            saveGlobalSettings();
            renderAllVisibleFloors();
        });

        body.querySelector('#afw-modal-merge-zheye')?.addEventListener('change', (e) => {
            settings.merge_with_zheye = !!e.target.checked;
            saveGlobalSettings();
            renderAllVisibleFloors();
        });

        body.querySelector('#afw-modal-show-banner')?.addEventListener('change', (e) => {
            settings.show_banner = !!e.target.checked;
            saveGlobalSettings();
            renderAllVisibleFloors();
        });

        body.querySelector('#afw-modal-clear-all')?.addEventListener('click', async () => {
            if (!confirm('确定将当前聊天的全部番外支线解除隔离并恢复为主线吗？')) return;
            for (const r of rounds) {
                if (r.type === 'round') {
                    await toggleRoundFanwai(r.id, false);
                } else {
                    await toggleFromUserFloor(r.id, false);
                }
            }
            renderModalContent();
        });

        body.querySelectorAll('[data-jump]').forEach((el) => {
            el.addEventListener('click', () => {
                const id = el.getAttribute('data-jump');
                const target = document.querySelector(`#chat .mes[mesid="${id}"]`);
                if (target) {
                    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    document.getElementById('anima-fw-modal-mask')?.classList.add('afw-hidden');
                } else {
                    notify(`楼层 #${id} 当前未加载在屏幕范围内`, 'info');
                }
            });
        });

        body.querySelectorAll('[data-restore-id]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const id = Number(btn.getAttribute('data-restore-id'));
                const type = btn.getAttribute('data-restore-type');
                if (type === 'round') {
                    await toggleRoundFanwai(id, false);
                } else {
                    await toggleFromUserFloor(id, false);
                }
                renderModalContent();
            });
        });
    }

    function openManagerModal() {
        const mask = ensureModalDOM();
        renderModalContent();
        mask.classList.remove('afw-hidden');
    }

    function refreshModalIfOpen() {
        const mask = document.getElementById('anima-fw-modal-mask');
        if (mask && !mask.classList.contains('afw-hidden')) {
            renderModalContent();
        }
    }

    // ---------------------------------------------------------
    // 8. SillyTavern 生命周期事件监听
    // ---------------------------------------------------------

    function markLatestUserIfInMode() {
        if (!isFanwaiMode()) return;
        const chat = getChat();
        const lastIdx = chat.length - 1;
        if (lastIdx <= 0) return;
        const msg = chat[lastIdx];
        if (!msg || !isUserMessage(msg)) return;
        if (msg.extra?.[EXTRA_FLAG] === true) return;

        setMessageExtraFlag(msg, true);
        recomputeFanwaiCache();
        scheduleSaveChat();
        renderFloorDecorations(lastIdx);
        console.log(LOG_PREFIX, `番外模式已自动标记 User 楼层 #${lastIdx}`);
    }

    function markLatestAiIfInMode() {
        if (!isGenerating || genIsSwipe) return;

        const chat = getChat();
        const lastIdx = chat.length - 1;
        if (lastIdx <= 0) return;
        const msg = chat[lastIdx];
        if (!msg || isUserMessage(msg) || isSystemMessage(msg)) return;

        const userIndices = findPairedUserIndices(chat, lastIdx);
        const pairedUserMarked = userIndices.some((u) => isFloorFanwai(u));
        if (!genStartedInFanwai && !isFanwaiMode() && !pairedUserMarked) return;

        setMessageExtraFlag(msg, true);
        for (const u of userIndices) {
            setMessageExtraFlag(chat[u], true);
        }
        recomputeFanwaiCache();
        scheduleSaveChat();

        renderFloorDecorations(lastIdx);
        userIndices.forEach((u) => renderFloorDecorations(u));
        console.log(LOG_PREFIX, `已自动标记本轮番外 (AI #${lastIdx})`);
    }

    function bindEvents() {
        const ctx = getSTContext();
        const es = ctx?.eventSource;
        const et = ctx?.eventTypes || {};
        if (!es) return;

        const onChatChanged = () => {
            isGenerating = false;
            genStartedInFanwai = false;
            genIsSwipe = false;
            installTavernHelperHook();
            recomputeFanwaiCache();
            ensureQrToggleMounted();
            setTimeout(() => {
                recomputeFanwaiCache();
                renderAllVisibleFloors();
                ensureQrToggleMounted();
            }, 250);
            // 二次对齐，兼容延迟挂载楼底栏的插件（如折页）
            setTimeout(() => renderAllVisibleFloors(), 900);
        };

        es.on(et.CHAT_CHANGED || 'chat_id_changed', onChatChanged);

        es.on(et.MESSAGE_SENT || 'message_sent', () => {
            markLatestUserIfInMode();
        });

        es.on(et.USER_MESSAGE_RENDERED || 'user_message_rendered', (mesId) => {
            const chat = getChat();
            if (isFanwaiMode() && Number(mesId) === chat.length - 1) {
                markLatestUserIfInMode();
            }
            renderFloorDecorations(mesId);
            setTimeout(() => renderFloorDecorations(mesId), 220);
        });

        es.on(et.GENERATION_STARTED || 'generation_started', (type, arg1, arg2) => {
            const isDryRun = arg1 === true || arg2 === true;
            if (isDryRun) return;
            isGenerating = true;
            genIsSwipe = type === 'swipe';
            genStartedInFanwai = isFanwaiMode();
            if (!genIsSwipe && genStartedInFanwai) {
                markLatestUserIfInMode();
            }
        });

        es.on(et.CHARACTER_MESSAGE_RENDERED || 'character_message_rendered', (mesId) => {
            const chat = getChat();
            if (isGenerating && !genIsSwipe && Number(mesId) === chat.length - 1) {
                markLatestAiIfInMode();
            }
            renderFloorDecorations(mesId);
            setTimeout(() => renderFloorDecorations(mesId), 220);
        });

        // 必须同步打标（不加前置 await），确保抢在 Anima 的 50ms 延时与 handleStatusUpdate 之前完成
        es.on(et.GENERATION_ENDED || 'generation_ended', () => {
            markLatestAiIfInMode();
            isGenerating = false;
            genStartedInFanwai = false;
            genIsSwipe = false;
            setTimeout(() => {
                renderAllVisibleFloors();
                refreshModalIfOpen();
            }, 80);
            setTimeout(() => renderAllVisibleFloors(), 450);
        });

        es.on(et.GENERATION_STOPPED || 'generation_stopped', () => {
            isGenerating = false;
            genStartedInFanwai = false;
            genIsSwipe = false;
        });

        es.on(et.MESSAGE_SWIPED || 'message_swiped', (mesId) => {
            setTimeout(() => renderFloorDecorations(mesId), 80);
        });

        es.on(et.MESSAGE_UPDATED || 'message_updated', (mesId) => {
            setTimeout(() => renderFloorDecorations(mesId), 80);
        });

        es.on(et.MESSAGE_EDITED || 'message_edited', (mesId) => {
            setTimeout(() => renderFloorDecorations(mesId), 80);
        });

        es.on(et.MESSAGE_DELETED || 'message_deleted', () => {
            recomputeFanwaiCache();
            setTimeout(() => {
                renderAllVisibleFloors();
                refreshModalIfOpen();
            }, 80);
        });

        es.on(et.MORE_MESSAGES_LOADED || 'more_messages_loaded', () => {
            setTimeout(() => renderAllVisibleFloors(), 100);
            setTimeout(() => renderAllVisibleFloors(), 500);
        });

        window.addEventListener('anima:status_updated', (ev) => {
            const id = Number(ev?.detail?.msgId);
            if (Number.isInteger(id) && id > 0) {
                setTimeout(() => renderFloorDecorations(id), 100);
            }
        });
    }

    // ---------------------------------------------------------
    // 9. 启动入口
    // ---------------------------------------------------------

    function waitForTavernHelper(attempt = 0) {
        if (installTavernHelperHook()) {
            return;
        }
        if (attempt < 40) {
            setTimeout(() => waitForTavernHelper(attempt + 1), 500);
        } else {
            console.warn(LOG_PREFIX, '等待 TavernHelper 超时，部分拦截功能暂未激活');
        }
    }

    function boot() {
        waitForTavernHelper();
        recomputeFanwaiCache();
        bindEvents();
        ensureQrToggleMounted();
        setupQrObserver();
        setupChatObserver();
        addExtensionsMenuEntry();
        renderAllVisibleFloors();
        // 兼容启动顺序晚于本插件的同排底栏（如折页）
        setTimeout(() => renderAllVisibleFloors(), 900);
        console.log(LOG_PREFIX, `插件已启动 v${VERSION}`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 300));
    } else {
        setTimeout(boot, 300);
    }
})();
