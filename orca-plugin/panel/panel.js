(function () {
  'use strict';

  var api = window.orca;
  var state = {
    tab: 'sessions',
    query: '',
    agent: 'all',
    includeSubagents: false,
    selectedSessionId: '',
    selectedFilePath: '',
    data: null,
    handoffPreview: null,
    diffModes: {},
    loading: false
  };

  var toastTimer = null;
  var searchTimer = null;

  var el = {
    summaryLine: document.getElementById('summaryLine'),
    refreshBtn: document.getElementById('refreshBtn'),
    tabSessions: document.getElementById('tabSessions'),
    tabFiles: document.getElementById('tabFiles'),
    searchInput: document.getElementById('searchInput'),
    agentPills: document.getElementById('agentPills'),
    subagentToggleWrap: document.getElementById('subagentToggleWrap'),
    subagentToggle: document.getElementById('subagentToggle'),
    toast: document.getElementById('toast'),
    errorBanner: document.getElementById('errorBanner'),
    sessionsPane: document.getElementById('sessionsPane'),
    filesPane: document.getElementById('filesPane'),
    sessionsCountMeta: document.getElementById('sessionsCountMeta'),
    filteredMeta: document.getElementById('filteredMeta'),
    sessionList: document.getElementById('sessionList'),
    sessionDetail: document.getElementById('sessionDetail'),
    filesCountMeta: document.getElementById('filesCountMeta'),
    fileList: document.getElementById('fileList'),
    fileDetail: document.getElementById('fileDetail')
  };

  function agentLabel(a) {
    if (a === 'claude') return 'Claude';
    if (a === 'codex') return 'Codex';
    if (a === 'gemini') return 'Gemini';
    if (a === 'antigravity') return 'Antigravity';
    return String(a || 'agent');
  }

  function formatRelTime(ts) {
    if (!ts || !Number.isFinite(ts)) return '';
    var diff = Math.max(0, Date.now() - ts);
    var min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + ' 小时前';
    var day = Math.floor(hr / 24);
    if (day < 30) return day + ' 天前';
    var d = new Date(ts);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function formatTokens(n) {
    if (!n || n <= 0) return '';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M tok';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k tok';
    return n + ' tok';
  }

  function baseName(p) {
    var s = String(p || '').replace(/\\/g, '/');
    var idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function clearEl(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function h(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === undefined || v === null || v === false) return;
        if (k === 'className') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k.indexOf('on') === 0 && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else {
          node.setAttribute(k, v === true ? '' : String(v));
        }
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach(function (c) {
        if (!c) return;
        if (typeof c === 'string') node.appendChild(document.createTextNode(c));
        else node.appendChild(c);
      });
    }
    return node;
  }

  function showToast(msg) {
    if (toastTimer) clearTimeout(toastTimer);
    el.toast.textContent = msg;
    el.toast.hidden = false;
    toastTimer = setTimeout(function () {
      el.toast.hidden = true;
    }, 3200);
  }

  function showError(msg) {
    if (!msg) {
      el.errorBanner.hidden = true;
      el.errorBanner.textContent = '';
      return;
    }
    el.errorBanner.textContent = msg;
    el.errorBanner.hidden = false;
  }

  function copyTextSafely(text) {
    return new Promise(function (resolve) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(
          function () { resolve(true); },
          function () { resolve(fallbackCopy(text)); }
        );
      } else {
        resolve(fallbackCopy(text));
      }
    });
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch (_err) {
      return false;
    }
  }

  function renderDiffBlock(patchText) {
    var pre = h('pre', { className: 'diff-pre' });
    var lines = String(patchText || '').split(/\r?\n/).slice(0, 32);
    lines.forEach(function (line) {
      var cls = 'diff-line';
      if (line.indexOf('+') === 0) cls += ' diff-add';
      else if (line.indexOf('-') === 0) cls += ' diff-del';
      pre.appendChild(h('span', { className: cls, text: line }));
    });
    return pre;
  }

  function renderProseDiff(proseDiff) {
    var wrap = h('div');
    if (!proseDiff || !Array.isArray(proseDiff.segments) || proseDiff.segments.length === 0) {
      wrap.appendChild(h('div', { className: 'muted', text: '（无可用文本差异）' }));
      return wrap;
    }

    var summaryText = '无文本差异';
    if (proseDiff.isFullCreate) {
      summaryText = '新建文档 · 增 ' + proseDiff.addedUnits + ' 字/词';
    } else if (proseDiff.isFullDelete) {
      summaryText = '删除文档 · 删 ' + proseDiff.removedUnits + ' 字/词';
    } else if (proseDiff.hasDiff) {
      summaryText =
        '改 ' + proseDiff.changedBlocks + ' 处 · 删 ' + proseDiff.removedUnits + ' / 增 ' + proseDiff.addedUnits + ' 字/词';
    }
    wrap.appendChild(h('div', { className: 'prose-summary', text: summaryText }));

    var box = h('div', { className: 'prose-box' });
    proseDiff.segments.forEach(function (seg) {
      if (!seg || !seg.text) return;
      if (seg.kind === 'del') {
        box.appendChild(h('del', { className: 'prose-del', text: seg.text }));
      } else if (seg.kind === 'add') {
        box.appendChild(h('ins', { className: 'prose-add', text: seg.text }));
      } else {
        box.appendChild(document.createTextNode(seg.text));
      }
    });
    wrap.appendChild(box);
    return wrap;
  }

  function getEditKey(e, fallbackIdx) {
    return e.id || ((e.filePath || 'edit') + ':' + (e.timestamp || 0) + ':' + (fallbackIdx || 0));
  }

  function getEditMode(e, key) {
    if (state.diffModes[key]) return state.diffModes[key];
    return e.isProse ? 'prose' : 'code';
  }

  function renderModeSwitch(key, mode) {
    return h('div', { className: 'mode-switch', role: 'group', 'aria-label': '对比视图切换' }, [
      h('button', {
        className: 'mode-btn' + (mode === 'prose' ? ' is-active' : ''),
        type: 'button',
        text: '文档红线',
        onClick: function () {
          state.diffModes[key] = 'prose';
          render();
        }
      }),
      h('button', {
        className: 'mode-btn' + (mode === 'code' ? ' is-active' : ''),
        type: 'button',
        text: '代码行',
        onClick: function () {
          state.diffModes[key] = 'code';
          render();
        }
      })
    ]);
  }

  function renderEditDiffSection(e, key, mode) {
    if (mode === 'prose') {
      return renderProseDiff(e.proseDiff);
    }
    return e.patchText
      ? renderDiffBlock(e.patchText)
      : h('div', { className: 'muted', text: '（无可用 diff 片段）' });
  }

  function renderHandoffPreview(kind, keyId) {
    var p = state.handoffPreview;
    if (!p || p.kind !== kind || p.keyId !== keyId) return null;
    var ta = h('textarea', {
      className: 'handoff-textarea',
      readonly: true,
      'aria-label': '脱敏交接摘要预览'
    });
    ta.value = p.markdown;
    return h('div', { className: 'handoff-box' }, [
      h('div', { className: 'section-meta' }, [
        h('span', { text: '脱敏交接预览 · 已脱敏 ' + p.redactedCount + ' 处密钥' }),
        h('button', {
          className: 'btn btn-subtle',
          type: 'button',
          text: '关闭',
          onClick: function () {
            state.handoffPreview = null;
            render();
          }
        })
      ]),
      ta
    ]);
  }

  function exportMarkdown(suggestedName, markdown) {
    if (api && api.files && typeof api.files.saveAs === 'function') {
      api.files
        .saveAs({
          suggestedName: suggestedName,
          mimeType: 'text/markdown',
          data: markdown
        })
        .then(function (res) {
          if (res && res.status === 'saved') showToast('已导出 ' + suggestedName);
        })
        .catch(function (err) {
          showError('导出失败: ' + String(err));
        });
    } else {
      copyTextSafely(markdown).then(function () {
        showToast('当前环境不支持直接保存，已复制到剪贴板');
      });
    }
  }

  function requestState(methodName) {
    if (!api || !api.plugin || typeof api.plugin.request !== 'function') {
      showError('未检测到 Orca 插件通信桥（window.orca.plugin.request）。');
      return;
    }
    state.loading = true;
    el.refreshBtn.disabled = true;
    showError('');

    var payload = {
      query: state.query,
      agent: state.agent,
      includeSubagents: state.includeSubagents,
      includeNoise: false
    };
    if (state.selectedSessionId) payload.selectedSessionId = state.selectedSessionId;
    if (state.selectedFilePath) payload.selectedFilePath = state.selectedFilePath;

    api.plugin
      .request(methodName || 'patchtrail.state', payload)
      .then(function (res) {
        state.data = res;
        if (res && res.selectedSession && res.selectedSession.id) {
          state.selectedSessionId = res.selectedSession.id;
        }
        if (res && res.selectedFilePath) {
          state.selectedFilePath = res.selectedFilePath;
        }
        render();
      })
      .catch(function (err) {
        showError('读取失败: ' + String(err && err.message ? err.message : err));
      })
      .finally(function () {
        state.loading = false;
        el.refreshBtn.disabled = false;
      });
  }

  function triggerSessionHandoff(session, doExport) {
    if (!session || !api || !api.plugin) return;
    api.plugin
      .request('patchtrail.handoffSession', { sessionId: session.id })
      .then(function (res) {
        state.handoffPreview = {
          kind: 'session',
          keyId: session.id,
          markdown: res.markdown,
          redactedCount: res.redactedCount || 0
        };
        render();
        if (doExport) {
          var safe = String(session.agent || 'agent') + '-handoff.md';
          exportMarkdown(safe, res.markdown);
          return;
        }
        copyTextSafely(res.markdown).then(function (copied) {
          if (copied) {
            showToast('已复制 · 自动脱敏 ' + (res.redactedCount || 0) + ' 处密钥');
          } else {
            showToast('已生成预览（剪贴板受限，请在下方框内复制）· 脱敏 ' + (res.redactedCount || 0) + ' 处');
          }
        });
      })
      .catch(function (err) {
        showError('生成交接包失败: ' + String(err && err.message ? err.message : err));
      });
  }

  function triggerFileHandoff(filePath, doExport) {
    if (!filePath || !api || !api.plugin) return;
    api.plugin
      .request('patchtrail.handoffFile', { filePath: filePath })
      .then(function (res) {
        state.handoffPreview = {
          kind: 'file',
          keyId: filePath,
          markdown: res.markdown,
          redactedCount: res.redactedCount || 0
        };
        render();
        if (doExport) {
          exportMarkdown(baseName(filePath) + '-blame-handoff.md', res.markdown);
          return;
        }
        copyTextSafely(res.markdown).then(function (copied) {
          if (copied) {
            showToast('已复制该文件跨AI交接包 · 脱敏 ' + (res.redactedCount || 0) + ' 处密钥');
          } else {
            showToast('已生成预览（请在下方框内复制）· 脱敏 ' + (res.redactedCount || 0) + ' 处');
          }
        });
      })
      .catch(function (err) {
        showError('生成文件交接包失败: ' + String(err && err.message ? err.message : err));
      });
  }

  function renderSessionsPane(data) {
    var sessions = data.sessions || [];
    el.sessionsCountMeta.textContent = '会话 · ' + sessions.length;
    var filtered = [];
    if (data.filteredSubagents > 0) filtered.push('已隐藏 ' + data.filteredSubagents + ' 个子代理');
    if (data.filteredNoise > 0) filtered.push('已隐藏 ' + data.filteredNoise + ' 条探针');
    el.filteredMeta.textContent = filtered.join(' · ');

    clearEl(el.sessionList);
    if (sessions.length === 0) {
      el.sessionList.appendChild(h('div', { className: 'empty-state', text: '没有匹配的本地会话记录。' }));
    } else {
      sessions.forEach(function (s) {
        var active = data.selectedSession && data.selectedSession.id === s.id;
        var row = h(
          'button',
          {
            className: 'row-item' + (active ? ' is-selected' : ''),
            type: 'button',
            onClick: function () {
              state.selectedSessionId = s.id;
              state.handoffPreview = null;
              requestState('patchtrail.state');
            }
          },
          [
            h('div', { className: 'row-title', text: s.title || '(无标题会话)' }),
            h('div', { className: 'row-sub' }, [
              h('span', { className: 'agent-tag', text: agentLabel(s.agent) }),
              h('span', { text: formatRelTime(s.updatedAt) }),
              h('span', { text: s.turns + ' 轮' }),
              h('span', { text: s.editCount + ' 处改写' }),
              s.isSubagent ? h('span', { text: '子代理' }) : null
            ])
          ]
        );
        el.sessionList.appendChild(row);
      });
    }

    clearEl(el.sessionDetail);
    var sel = data.selectedSession;
    if (!sel) {
      el.sessionDetail.appendChild(h('div', { className: 'empty-state', text: '点击上方任意会话查看提示词、文件改写与 Diff。' }));
      return;
    }

    var tokenText = formatTokens((sel.tokens && sel.tokens.inputTokens || 0) + (sel.tokens && sel.tokens.outputTokens || 0));
    var actions = [
      h('button', {
        className: 'btn btn-primary',
        type: 'button',
        text: '复制脱敏交接包',
        onClick: function () { triggerSessionHandoff(sel, false); }
      })
    ];
    if (api && api.files && typeof api.files.saveAs === 'function') {
      actions.push(
        h('button', {
          className: 'btn',
          type: 'button',
          text: '导出 .md',
          onClick: function () { triggerSessionHandoff(sel, true); }
        })
      );
    }

    var head = h('div', { className: 'detail-head' }, [
      h('div', { className: 'detail-title', text: sel.title || '(无标题)' }),
      h('div', { className: 'row-sub' }, [
        h('span', { className: 'agent-tag', text: agentLabel(sel.agent) }),
        h('span', { text: formatRelTime(sel.updatedAt) }),
        h('span', { text: sel.turns + ' 轮' }),
        h('span', { text: sel.editCount + ' 处改写' }),
        tokenText ? h('span', { text: tokenText }) : null
      ]),
      sel.cwd ? h('div', { className: 'detail-path', text: sel.cwd + (sel.branch ? '  (' + sel.branch + ')' : '') }) : null,
      h('div', { className: 'action-row' }, actions),
      renderHandoffPreview('session', sel.id)
    ]);
    el.sessionDetail.appendChild(head);

    el.sessionDetail.appendChild(h('div', { className: 'block-heading', text: '最近用户指令 (' + (sel.userPrompts || []).length + ')' }));
    if (!sel.userPrompts || sel.userPrompts.length === 0) {
      el.sessionDetail.appendChild(h('div', { className: 'muted', text: '未记录直接用户提示词（可能为后台子代理）。' }));
    } else {
      var ul = h('ul', { className: 'prompt-list' });
      sel.userPrompts.slice(-6).forEach(function (p) {
        ul.appendChild(h('li', { text: p }));
      });
      el.sessionDetail.appendChild(ul);
    }

    el.sessionDetail.appendChild(h('div', { className: 'block-heading', text: '文件改写与 Diff (' + (sel.edits || []).length + ')' }));
    if (!sel.edits || sel.edits.length === 0) {
      el.sessionDetail.appendChild(h('div', { className: 'muted', text: '本会话未检测到直接文件写入或编辑调用。' }));
    } else {
      sel.edits.slice().reverse().slice(0, 12).forEach(function (e, idx) {
        var key = getEditKey(e, idx);
        var mode = getEditMode(e, key);
        var card = h('div', { className: 'edit-card' }, [
          h('div', { className: 'edit-head' }, [
            h('span', { className: 'edit-file', text: baseName(e.filePath), title: e.filePath }),
            renderModeSwitch(key, mode)
          ]),
          h('div', { className: 'edit-meta-row' }, [
            h('span', { className: 'muted', text: e.tool + ' · ' + formatRelTime(e.timestamp) })
          ]),
          renderEditDiffSection(e, key, mode)
        ]);
        el.sessionDetail.appendChild(card);
      });
    }
  }

  function renderFilesPane(data) {
    var files = data.topFiles || [];
    el.filesCountMeta.textContent = '文件 · ' + files.length;

    clearEl(el.fileList);
    if (files.length === 0) {
      el.fileList.appendChild(h('div', { className: 'empty-state', text: '没有匹配的文件改写记录。' }));
    } else {
      files.forEach(function (f) {
        var active = data.selectedFilePath && data.selectedFilePath === f.filePath;
        var row = h(
          'button',
          {
            className: 'row-item' + (active ? ' is-selected' : ''),
            type: 'button',
            onClick: function () {
              state.selectedFilePath = f.filePath;
              state.handoffPreview = null;
              requestState('patchtrail.state');
            }
          },
          [
            h('div', { className: 'row-title', text: f.baseName || baseName(f.filePath) }),
            f.dirName ? h('div', { className: 'dir-line', text: f.dirName, title: f.filePath }) : null,
            h('div', { className: 'row-sub' }, [
              h('span', { text: f.count + ' 次改写' }),
              h('span', { text: formatRelTime(f.latestAt) })
            ].concat((f.agents || []).map(function (a) {
              return h('span', { className: 'agent-tag', text: agentLabel(a) });
            })))
          ]
        );
        el.fileList.appendChild(row);
      });
    }

    clearEl(el.fileDetail);
    var target = data.selectedFilePath;
    var events = data.selectedFileBlame || [];
    if (!target) {
      el.fileDetail.appendChild(h('div', { className: 'empty-state', text: '点击上方文件查看跨 AI 改写时间线。' }));
      return;
    }

    var actions = [
      h('button', {
        className: 'btn btn-primary',
        type: 'button',
        text: '复制该文件跨AI交接包',
        onClick: function () { triggerFileHandoff(target, false); }
      })
    ];
    if (api && api.files && typeof api.files.saveAs === 'function') {
      actions.push(
        h('button', {
          className: 'btn',
          type: 'button',
          text: '导出 .md',
          onClick: function () { triggerFileHandoff(target, true); }
        })
      );
    }

    el.fileDetail.appendChild(
      h('div', { className: 'detail-head' }, [
        h('div', { className: 'detail-title', text: baseName(target) }),
        h('div', { className: 'detail-path', text: target }),
        h('div', { className: 'action-row' }, actions),
        renderHandoffPreview('file', target)
      ])
    );

    el.fileDetail.appendChild(h('div', { className: 'block-heading', text: '跨 AI 改写时间线 (' + events.length + ')' }));
    if (events.length === 0) {
      el.fileDetail.appendChild(h('div', { className: 'muted', text: '未找到该文件的历史改写记录。' }));
    } else {
      events.forEach(function (e, idx) {
        var key = 'file:' + getEditKey(e, idx);
        var mode = getEditMode(e, key);
        var card = h('div', { className: 'edit-card' }, [
          h('div', { className: 'edit-head' }, [
            h('span', { className: 'agent-tag', text: agentLabel(e.agent) }),
            renderModeSwitch(key, mode)
          ]),
          h('div', { className: 'edit-meta-row' }, [
            h('span', { className: 'muted', text: e.tool + ' · ' + formatRelTime(e.timestamp) })
          ]),
          e.promptSummary
            ? h('div', { className: 'row-title', text: e.promptSummary })
            : h('div', { className: 'muted', text: e.sessionTitle || '(无提示词摘要)' }),
          renderEditDiffSection(e, key, mode)
        ]);
        el.fileDetail.appendChild(card);
      });
    }
  }

  function render() {
    var data = state.data;
    el.tabSessions.classList.toggle('is-active', state.tab === 'sessions');
    el.tabSessions.setAttribute('aria-selected', state.tab === 'sessions' ? 'true' : 'false');
    el.tabFiles.classList.toggle('is-active', state.tab === 'files');
    el.tabFiles.setAttribute('aria-selected', state.tab === 'files' ? 'true' : 'false');
    el.sessionsPane.hidden = state.tab !== 'sessions';
    el.filesPane.hidden = state.tab !== 'files';
    el.subagentToggleWrap.style.display = state.tab === 'sessions' ? '' : 'none';

    if (!data) return;
    var s = data.summary || { totalSessions: 0, totalEdits: 0, byAgent: {} };
    var parts = [data.visibleCount + ' 可见会话（总 ' + s.totalSessions + '）', s.totalEdits + ' 处改写'];
    if (data.workspace && data.workspace.displayName) {
      parts.push('当前工作区: ' + data.workspace.displayName);
    }
    el.summaryLine.textContent = parts.join(' · ');

    if (state.tab === 'sessions') renderSessionsPane(data);
    else renderFilesPane(data);
  }

  el.tabSessions.addEventListener('click', function () {
    state.tab = 'sessions';
    render();
  });

  el.tabFiles.addEventListener('click', function () {
    state.tab = 'files';
    render();
  });

  el.refreshBtn.addEventListener('click', function () {
    requestState('patchtrail.refresh');
  });

  el.searchInput.addEventListener('input', function () {
    state.query = el.searchInput.value || '';
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      requestState('patchtrail.state');
    }, 180);
  });

  el.agentPills.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-agent]') : null;
    if (!btn) return;
    state.agent = btn.getAttribute('data-agent') || 'all';
    var buttons = el.agentPills.querySelectorAll('button[data-agent]');
    buttons.forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-agent') === state.agent);
    });
    requestState('patchtrail.state');
  });

  el.subagentToggle.addEventListener('change', function () {
    state.includeSubagents = Boolean(el.subagentToggle.checked);
    requestState('patchtrail.state');
  });

  if (api && typeof api.on === 'function') {
    api.on('theme', function () {
      // Orca updates html.light/dark and --orca-* CSS variables before emitting this event.
    });
  }

  if (api && api.plugin && typeof api.plugin.on === 'function') {
    api.plugin.on('patchtrail.updated', function () {
      requestState('patchtrail.state');
    });
  }

  requestState('patchtrail.state');
})();
