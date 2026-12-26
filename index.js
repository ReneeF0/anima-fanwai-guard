/**
 * Anima 番外隔离 (Anima Side-Story Guard) v1.1.0
 *
 * 核心能力（完全独立插件，不改动 Anima 任何源码文件）：
 * 1. 每层 User 楼与 Char 楼的「头（顶部操作区）」和「尾（楼层底端）」均配有轻量番外按钮：
 *    - 仅切换该轮（User + Char 一对楼层）是否标为番外，翻旧楼补标绝不误触全局模式。
 *    - 若在刚发出 User 消息、Char 尚未回复或正在生成时就点击该 User 楼的番外按钮，Char 回复出来后会自动继承本轮番外标记并拦截本次状态更新。
 * 2. 快速回复栏提供「番外模式」总开关（支持在管理面板中自由选择显示或隐藏）：
 *    - 开启后新对话自动标为番外并跳过状态更新；关闭后完全走正常主线，绝不拦截。
 * 3. 主线状态无缝继承：
 *    - 回到主线后，Anima 的 findBaseStatus / getIncrementalChatContext / {{ANIMA_BASE_STATUS}} / GC 状态清洗会自动跳过番外楼层，直接衔接番外前最近一层主线的 anima_data。
 * 4. 补标可逆：
 *    - 回复已生成状态后才补点番外，会自动备份该楼 anima_data 再清除；点击「恢复主线」时自动还原。
 */

(function () {
    'use strict';

    if (window.__ANIMA_FANWAI_GUARD_LOADED__) return;
    window.__ANIMA_FANWAI_GUARD_LOADED__ = true;

    const LOG_PREFIX = '[Anima 番外隔离]';
    const EXTRA_FLAG = 'anima_fanwai';
    const EXTRA_BACKUP = 'anima_fanwai_backup';
    const META_MODE_KEY = 'anima_fanwai_mode';
    const SETTINGS_KEY = 'anima_fanwai_guard';

    const DEFAULT_SETTINGS = {
        show_qr_button: true,
        show_banner: true,
        show_tail_button: true,
    };

    const SPARKLES_SVG = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
             stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>
            <path d="M20 3v4"/><path d="M22 5h-4"/>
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
    // 2. 番外模式（每个聊天独立保存，默认关闭）
    // ---------------------------------------------------------

    function isFanwaiMode() {
        const ctx = getSTContext();
        if (!ctx?.chatId || !ctx?.chatMetadata) return false;
        return ctx.chatMetadata[META_MODE_KEY] === true;
    }

    async function setFanwaiMode(enabled) {
        const ctx = getSTContext();
        if (!ctx?.chatId) {
            notify('请先打开一个聊天窗口再开启番外模式', 'warning');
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
            notify('已开启番外模式：接下来的对话将自动标为番外，不计入 Anima 记忆与状态', 'info');
        } else {
            notify('已关闭番外模式：新对话已恢复正常主线（自动继承主线状态与总结）', 'success');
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

    /**
     * 查找某层 AI 消息紧邻的前置 User 消息（支持单条或连续多条 User 输入）
     */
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

    /**
     * 从某层 User 消息向后查找与之配对的 AI 回复楼层；若尚未回复则返回 -1
     */
    function findPairedAiIndex(chat, userIdx) {
        for (let i = userIdx + 1; i < chat.length; i++) {
            const m = chat[i];
            if (!m || isSystemMessage(m)) continue;
            if (isUserMessage(m)) continue; // 跳过连续多条 User 输入
            return i;
        }
        return -1;
    }

    /**
     * 查找包含 userIdx 在内的同一批连续 User 楼层（用于尚未生成 AI 回复时的单侧标记）
     */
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

    /**
     * 取消当前正在屏幕上倒计时的 Anima 状态更新弹窗（防止刚标完番外它就写进去了）
     */
    function cancelActiveAnimaCountdown() {
        const cancelBtn = document.getElementById('anima-btn-cancel');
        if (cancelBtn) {
            cancelBtn.click();
            console.log(LOG_PREFIX, '已自动取消当前 Anima 状态更新倒计时');
        }
    }

    /**
     * 备份并清除指定 AI 楼层的 anima_data，同时剥离 {{ANIMA_STATUS::id}} 避免出现 [Anima: No Data]
     */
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

    /**
     * 取消番外时，若存在之前备份的 anima_data，则自动还原
     */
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

    /**
     * 检查在 aiIdx 之后是否已有后续主线 AI 楼层写入了状态（用于补标旧楼层时的友好提醒）
     */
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

    /**
     * 切换一整轮（AI 楼 + 其前置 User 楼）的番外状态（不影响全局番外模式）
     */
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
                notify(`已将 ${rangeLabel} 标为番外并备份清除状态；若后续主线楼层状态受影响，可到后续楼层点一次状态刷新`, 'info');
            } else if (cleared) {
                notify(`已将 ${rangeLabel} 标为番外，并清除本楼状态（下次主线将自动继承番外前状态）`, 'success');
            } else {
                notify(`已将 ${rangeLabel} 标为番外，不计入 Anima 总结与状态`, 'success');
            }
        } else {
            const restored = await restoreFloorStatusFromBackup(aiIdx);
            scheduleSaveChat();
            renderFloorDecorations(aiIdx);
            userIndices.forEach((u) => renderFloorDecorations(u));
            refreshModalIfOpen();

            if (restored) {
                notify(`已将 ${rangeLabel} 恢复为主线，并还原了本楼状态数据`, 'success');
            } else {
                notify(`已将 ${rangeLabel} 恢复为主线（将正常计入后续 Anima 总结与状态）`, 'success');
            }
        }
    }

    /**
     * 从 User 楼层点击头/尾按钮：
     * - 若后面已有配对的 AI 回复：联动整轮（User + Char）一起切换
     * - 若尚未生成 AI 回复（或正在生成中）：先标记本批 User 楼层，等 AI 回复出来后自动继承本轮番外并拦截状态更新
     */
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
            notify(`已将 ${label} 标为番外，即将生成的本轮回复也会自动跳过记忆与状态`, 'success');
        } else {
            notify(`已将 ${label} 恢复为主线`, 'info');
        }
    }

    // ---------------------------------------------------------
    // 4. 核心拦截层：Hook window.TavernHelper（无侵入适配 Anima）
    // ---------------------------------------------------------

    function detectAnimaCaller(stack) {
        if (!stack) return null;

        // 1. Anima 状态系统 (status_logic.js)
        if (/status_logic\.js/i.test(stack)) {
            if (/handleStatusUpdate/i.test(stack)) return 'status_auto';
            if (/findBaseStatus/i.test(stack)) return 'status_base';
            if (/getTargetAIFloor/i.test(stack)) return 'status_target';
            if (/getIncrementalChatContext/i.test(stack)) return 'status_inc';
            if (/getCleanedContextForGC/i.test(stack)) return 'status_gc';
            if (/buildGCPayload/i.test(stack)) return 'status_gc_target';
            return null;
        }

        // 2. Anima 总结核心 (summary_logic.js)
        if (/summary_logic\.js/i.test(stack)) {
            if (/runSummarizationTask/i.test(stack)) return 'summary_run';
            return null;
        }

        // 3. Anima 总结预览 (summary.js)
        if (/summary\.js/i.test(stack)) {
            if (/previewSummary/i.test(stack)) return 'summary_preview';
            return null;
        }

        // 4. Anima 双轨 RAG / BM25 检索词构建 (interceptor.js)
        if (/constructRagQuery|constructBm25Query/i.test(stack)) {
            return 'rag_query';
        }

        return null;
    }

    /**
     * 找到最近一个「非番外且含有 anima_data」的主线 AI 楼层 ID
     */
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

        // Hook 1: getChatMessages
        helper.getChatMessages = function (...args) {
            // 极速通道：当前聊天没有任何番外楼层时，零开销原样放行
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

            // A. 自动状态更新门卫：如果最新楼层是番外，直接返回空数组，干净跳过倒计时和副 API
            if (caller === 'status_auto') {
                if (args[0] === -1 && isFloorFanwai(res[0]?.message_id)) {
                    console.log(LOG_PREFIX, `已拦截番外楼层 #${res[0].message_id} 的自动状态更新`);
                    return [];
                }
                return res;
            }

            // B. 基准状态回溯（findBaseStatus）：保留数组下标精确对齐，但把番外楼层伪装为 user 跳过
            if (caller === 'status_base') {
                return res.map((m) =>
                    isFloorFanwai(m.message_id)
                        ? { ...m, is_user: true, role: 'user' }
                        : m,
                );
            }

            // C. 总结任务（runSummarizationTask）：仅过滤真正的区间正文拉取，绝不破坏指针判断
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

                // 如果整个总结区间全部都是番外：返回 1 条空正文消息，让 Anima 优雅跳过总结 API 并推进指针
                if (filtered.length === 0) {
                    return [{ ...res[0], message: '' }];
                }
                return filtered;
            }

            // D. 增量状态上下文 / 寻址最新主线 AI / GC 清洗 / 总结预览 / RAG & BM25 检索词
            const filtered = res.filter((m) => !isFloorFanwai(m.message_id));
            if (filtered.length !== res.length) {
                console.log(
                    LOG_PREFIX,
                    `[${caller}] 已过滤 ${res.length - filtered.length} 条番外楼层`,
                );
            }
            return filtered;
        };

        // Hook 2: getVariables（仅在最新楼层为番外且 Anima status_logic 查询 latest 时回退至最近主线状态）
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
    // 5. UI 挂载：快速回复栏「番外模式」总开关（可自由关闭隐藏）
    // ---------------------------------------------------------

    function createQrToggleButton() {
        const btn = document.createElement('div');
        btn.id = 'anima-fanwai-qr-btn';
        btn.className = 'qr--button menu_button interactable';
        btn.setAttribute('role', 'button');
        btn.setAttribute('tabindex', '0');
        btn.innerHTML = `<span class="afw-dot"></span><span class="afw-label">番外: 关</span>`;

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
            label.textContent = active ? '番外模式: 开' : '番外: 关';
        }
        btn.title = active
            ? '当前处于连续番外模式：新消息自动标为番外，不计入 Anima 记忆与状态（点击关闭回归主线）'
            : '点击开启连续番外模式：之后的新对话自动不计入 Anima 总结与状态（关闭时完全走正常主线）';
    }

    function ensureQrToggleMounted() {
        const settings = getGlobalSettings();
        const existingBtn = document.getElementById('anima-fanwai-qr-btn');
        const existingFallback = document.getElementById('anima-fanwai-fallback-bar');

        // 用户选择隐藏快速回复栏按钮时，彻底移除不占位置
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
    // 6. UI 挂载：每层楼（User + Char）的头按钮 & 尾按钮
    // ---------------------------------------------------------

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
                headBtn.innerHTML = SPARKLES_SVG;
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
                ? '取消番外（恢复本轮参与 Anima 记忆与状态）'
                : '标为番外（本轮 User + Char 不计入 Anima 总结与状态）';
        }

        // --- B. User 名字旁轻量徽章（仅标记时显示） ---
        if (isUser) {
            const nameBox =
                mesEl.querySelector('.ch_name .flex-container') ||
                mesEl.querySelector('.name_text')?.parentElement;
            let pill = mesEl.querySelector('.anima-fw-user-pill');

            if (marked) {
                if (!pill && nameBox) {
                    pill = document.createElement('span');
                    pill.className = 'anima-fw-user-pill';
                    pill.title = '本轮已标为番外（不计入 Anima 记忆），点击恢复主线';
                    pill.textContent = '✨ 番外';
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

        // --- C. 尾部按钮 / 底部番外状态条（User 与 Char 均挂载在 .mes_block 最底端） ---
        const mesBlock = mesEl.querySelector('.mes_block');
        if (!mesBlock) return;

        let tailWrap = mesBlock.querySelector(':scope > .anima-fw-tail');

        // 如果用户关闭了尾按钮且本楼未标记（或同时关闭了提示条），直接移除容器
        const shouldShowTail =
            settings.show_tail_button !== false ||
            (marked && !isUser && settings.show_banner !== false);

        if (!shouldShowTail) {
            if (tailWrap) tailWrap.remove();
            return;
        }

        if (!tailWrap) {
            tailWrap = document.createElement('div');
            tailWrap.className = 'anima-fw-tail';
            mesBlock.appendChild(tailWrap);
        } else if (mesBlock.lastElementChild !== tailWrap) {
            // 确保始终贴在楼层最底部（位于正文与状态栏下方）
            mesBlock.appendChild(tailWrap);
        }

        if (marked && !isUser && settings.show_banner !== false) {
            // AI 楼层已标番外且开启提示条：显示简洁状态条 + 恢复主线按钮
            const userIndices = findPairedUserIndices(chat, idx).filter((u) => isFloorFanwai(u));
            const rangeText = userIndices.length > 0 ? `#${userIndices[0]}–#${idx}` : `#${idx}`;

            let banner = tailWrap.querySelector('.anima-fw-banner');
            if (!banner) {
                tailWrap.innerHTML = `
                    <div class="anima-fw-banner">
                        <div class="anima-fw-banner-left">
                            <span class="anima-fw-banner-icon">${SPARKLES_SVG}</span>
                            <span class="anima-fw-banner-text"></span>
                        </div>
                        <button type="button" class="anima-fw-restore-btn">恢复主线</button>
                    </div>
                `;
                banner = tailWrap.querySelector('.anima-fw-banner');
                banner.querySelector('.anima-fw-restore-btn').addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const curId = Number(tailWrap.closest('.mes')?.getAttribute('mesid'));
                    if (Number.isInteger(curId) && curId > 0) {
                        void toggleRoundFanwai(curId, false);
                    }
                });
            }
            const textEl = banner.querySelector('.anima-fw-banner-text');
            if (textEl) {
                textEl.innerHTML = `<strong>番外 ${rangeText}</strong> · 不计入 Anima 总结与状态`;
            }
        } else {
            // 未标番外（User/Char），或 User 已标番外，或关闭提示条后的紧凑尾按钮
            let tailBtn = tailWrap.querySelector('.anima-fw-tail-btn');
            if (!tailBtn) {
                tailWrap.innerHTML = `
                    <button type="button" class="anima-fw-tail-btn">
                        ${SPARKLES_SVG}
                        <span class="anima-fw-tail-label"></span>
                    </button>
                `;
                tailBtn = tailWrap.querySelector('.anima-fw-tail-btn');
                tailBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const curId = Number(tailWrap.closest('.mes')?.getAttribute('mesid'));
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
                labelEl.textContent = marked ? '已标番外 · 恢复主线' : '标为番外';
            }
            tailBtn.title = marked
                ? '点击将本轮恢复为主线（重新参与 Anima 总结与状态）'
                : '点击将本轮 User + Char 标为番外（不计入 Anima 总结与状态）';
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

    function setupChatObserver() {
        if (chatObserver) chatObserver.disconnect();
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;

        let pending = false;
        chatObserver = new MutationObserver((mutations) => {
            let hasAddedMes = false;
            for (const m of mutations) {
                if (m.addedNodes && m.addedNodes.length > 0) {
                    hasAddedMes = true;
                    break;
                }
            }
            if (!hasAddedMes || pending) return;
            pending = true;
            requestAnimationFrame(() => {
                pending = false;
                renderAllVisibleFloors();
            });
        });

        chatObserver.observe(chatEl, { childList: true });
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
                <div class="fa-fw fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton" style="color: #f59e0b;"></div>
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
                    <span>✨ Anima 番外隔离</span>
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

        // 收集所有标记的番外轮次（以 AI 楼为主，加上尚未回复的 User 番外）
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
            ? `<div class="afw-desc" style="text-align:center; padding:10px 0;">当前聊天还没有标记任何番外楼层</div>`
            : rounds.map((r) => `
                <div class="afw-list-item">
                    <div class="afw-list-main" data-jump="${r.id}" title="点击滚动到该楼层">
                        <div class="afw-list-title">${escapeHtml(r.label)}</div>
                        <div class="afw-list-snippet">${escapeHtml(r.snippet || '(空内容)')}</div>
                    </div>
                    <button type="button" class="afw-btn" data-restore-type="${r.type}" data-restore-id="${r.id}">恢复主线</button>
                </div>
            `).join('');

        body.innerHTML = `
            <div class="afw-card">
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">连续番外模式（当前聊天）</span>
                        <span class="afw-desc">开启后新对话自动标为番外；关闭后恢复正常主线（总结与状态照常运行）</span>
                    </div>
                    <button type="button" id="afw-modal-toggle-mode" class="afw-btn ${modeOn ? 'afw-btn-primary' : ''}">
                        ${modeOn ? '番外模式: 开' : '番外: 关'}
                    </button>
                </div>
            </div>

            <div class="afw-card">
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">快速回复栏显示「番外模式」按钮</span>
                        <span class="afw-desc">关掉后隐藏输入框旁的快捷按钮（仍可在此面板开关连续番外模式）</span>
                    </div>
                    <input type="checkbox" id="afw-modal-show-qr" ${settings.show_qr_button !== false ? 'checked' : ''} />
                </div>
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">每层楼底显示尾部「标为番外」按钮</span>
                        <span class="afw-desc">User 与 Char 楼层头尾双按钮，读完长回复不用翻回楼顶</span>
                    </div>
                    <input type="checkbox" id="afw-modal-show-tail" ${settings.show_tail_button !== false ? 'checked' : ''} />
                </div>
                <div class="afw-row">
                    <div class="afw-row-label">
                        <span class="afw-row-title">AI 番外楼底显示详细状态条</span>
                        <span class="afw-desc">关闭后改为紧凑小按钮样式</span>
                    </div>
                    <input type="checkbox" id="afw-modal-show-banner" ${settings.show_banner !== false ? 'checked' : ''} />
                </div>
            </div>

            <div class="afw-card">
                <div class="afw-row">
                    <span class="afw-row-title">拦截器状态</span>
                    <span class="${hookInstalled ? 'afw-status-ok' : 'afw-status-warn'}">
                        ${hookInstalled ? '● 已挂载 (TavernHelper)' : '● 等待酒馆助手就绪'}
                    </span>
                </div>
                <div class="afw-desc">
                    生效范围：Anima 自动/手动总结、总结预览、自动状态更新、状态基准继承、增量状态上下文、状态清洗(GC)、RAG/BM25 检索词。
                </div>
            </div>

            <div class="afw-card">
                <div class="afw-row">
                    <span class="afw-row-title">当前聊天已标番外 (${rounds.length})</span>
                    ${rounds.length > 0 ? `<button type="button" id="afw-modal-clear-all" class="afw-btn afw-btn-danger">全部恢复主线</button>` : ''}
                </div>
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

        body.querySelector('#afw-modal-show-banner')?.addEventListener('change', (e) => {
            settings.show_banner = !!e.target.checked;
            saveGlobalSettings();
            renderAllVisibleFloors();
        });

        body.querySelector('#afw-modal-clear-all')?.addEventListener('click', async () => {
            if (!confirm('确定将当前聊天的全部番外楼层恢复为主线吗？')) return;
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
        // 除了全局连续番外模式外，若用户在回复出来前手动点了本轮 User 楼层的番外按钮，也自动继承到本条 AI 回复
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
        });

        es.on(et.GENERATION_STOPPED || 'generation_stopped', () => {
            isGenerating = false;
            genStartedInFanwai = false;
            genIsSwipe = false;
        });

        es.on(et.MESSAGE_SWIPED || 'message_swiped', (mesId) => {
            setTimeout(() => renderFloorDecorations(mesId), 60);
        });

        es.on(et.MESSAGE_UPDATED || 'message_updated', (mesId) => {
            setTimeout(() => renderFloorDecorations(mesId), 60);
        });

        es.on(et.MESSAGE_EDITED || 'message_edited', (mesId) => {
            setTimeout(() => renderFloorDecorations(mesId), 60);
        });

        es.on(et.MESSAGE_DELETED || 'message_deleted', () => {
            recomputeFanwaiCache();
            setTimeout(() => {
                renderAllVisibleFloors();
                refreshModalIfOpen();
            }, 80);
        });

        es.on(et.MORE_MESSAGES_LOADED || 'more_messages_loaded', () => {
            setTimeout(() => renderAllVisibleFloors(), 80);
        });

        // Anima 写入状态栏重绘后，确保尾按钮仍稳稳贴在最底部
        window.addEventListener('anima:status_updated', (ev) => {
            const id = Number(ev?.detail?.msgId);
            if (Number.isInteger(id) && id > 0) {
                setTimeout(() => renderFloorDecorations(id), 80);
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
        console.log(LOG_PREFIX, '插件已启动 v1.1.0');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 300));
    } else {
        setTimeout(boot, 300);
    }
})();
