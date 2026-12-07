;(function initWorkspaceSettingsItems() {
  // 设置页条目注册表：每项一行标题 + 一行说明；parent 表示依赖的父开关，父项关闭时子项禁用。
  const categories = [
    ['appearance', '外观与输入', 'appearance input composer sidebar scroll'],
    ['indicators', '仪表与状态', 'indicators status meters'],
    ['translate', '翻译与网络', 'translation network'],
    ['roles', '角色与模型', 'roles agents review model costGuard'],
    ['system', '系统与诊断', 'system diagnostics']
  ]
  const sw = (key, label, desc, keywords = '', parent) => ({ kind: 'switch', key, label, desc, keywords, parent })
  const choice = (key, label, desc, options, fallback, keywords = '', parent) => ({ kind: 'choice', key, label, desc, options, fallback, keywords, parent })
  const custom = (id, label, desc, keywords = '') => ({ kind: 'custom', id, label, desc, keywords })

  const entries = {
    appearance: [
      custom('preset', '界面方案', '一键切换一组常用开关，应用前会先列出将改变的项', 'preset recommended defaults 推荐 精简 默认 方案'),
      sw('claudeModelPicker', '模型与思考等级选择器', '替换输入框原生的模型选择器，样式参照 Claude', 'model picker effort 模型 选择器'),
      choice('effortRheostatStyle', '思考等级调节样式', '滑杆：拖动切换档位；刻度：更紧凑的点选刻度',
        [['rheostat', '滑杆'], ['minimal', '刻度']], 'rheostat', 'rheostat style effort 变阻器', 'claudeModelPicker'),
      sw('effortRheostatSound', '切换档位提示音', '拖动思考等级时播放轻微的档位声', 'rheostat sound audio 音效', 'claudeModelPicker'),
      sw('autoExpandReasoning', '自动展开推理过程', '对话里的思考过程默认全部展开，不用逐条点开', 'reasoning expand thinking 推理'),
      sw('selectionTranslateFab', '选中文字快捷翻译', '在对话正文中选中文字后，旁边显示「翻译」按钮', 'translate selection fab 浮标'),
      sw('sleekScrollbar', '细滚动条', '滚动条平时隐藏，悬停或滚动时才显示', 'sleek scrollbar 滚动条'),
      choice('sidebarWorktreeView', '左侧工作树视图', '原生列表附带子代理状态胶囊；编排树展示父子工作树层级',
        [['native', '原生列表'], ['tree', '编排树']], 'native', 'sidebar worktree tree 编排树 左侧栏'),
      sw('compactCompletedSubtrees', '折叠已交付子工作树', '在编排树视图里将多个已交付子节点折叠收起', 'compact completed subtrees 折叠 已交付'),
      sw('chatScrollGuard', '长对话防回跳与阅读锁定', '展开更早历史保持锚点位置，流式输出上翻时不自动拉到底', 'scroll guard anchor 长对话 滚动 阅读锁')
    ],
    indicators: [
      sw('composerContextRing', '上下文占用环', '在输入框旁显示当前对话已占用的上下文比例', 'context input tokens ring 上下文'),
      sw('composerSpeedPill', '实时输出速度', '在输入框旁显示模型每秒输出的 token 数', 'speed throughput tok/s 速率'),
      sw('composerQuotaRing', '额度双环', '在输入框旁用内外两圈显示 5 小时窗口与周限额的剩余比例', 'quota weekly rings 5h 周限额 额度'),
      choice('composerIndicatorTone', '指示器配色', '彩色：按剩余多少变色；灰色：更安静', [['semantic', '彩色'], ['muted', '灰色']], 'semantic', 'indicator color tone 配色'),
      sw('composerIndicatorCompact', '紧凑模式', '输入框旁的指示器只显示图标，不显示数字', 'compact icon 紧凑'),
      sw('statusBarQuotas', '状态栏显示路由额度', '在底部状态栏显示当前路由账号的剩余额度', 'status bar quota route 状态栏 额度'),
      sw('hideIdleOfficialQuotas', '隐藏闲置官号', '路由到第三方渠道时，输入框与状态栏不显示没在使用的官方账号额度', 'idle official hide 闲置 官号'),
      sw('progressOrb', '任务进度状态球', '在概览中用一个小球的动态显示当前任务进行到哪一步', 'progress orb sphere 3d status 状态球'),
      choice('progressOrbMotion', '状态球动效', '跟随系统：系统开启「减弱动态效果」时状态球保持静止',
        [['auto', '跟随系统'], ['always', '始终播放']], 'auto', 'progress orb motion reduced animation 动效', 'progressOrb')
    ],
    translate: [
      sw('translateConsent', '允许发送待翻译文本到 Google / 微软翻译', '关闭时不会向外发送任何文本，翻译功能不可用', '翻译授权 translation consent privacy 隐私'),
      sw('autoTranslateReasoning', '自动翻译英文推理', '推理过程是英文时，自动翻译成目标语言', 'auto translate reasoning 推理 自动', 'translateConsent'),
      choice('translateMode', '显示方式', '双语对照：原文下方附译文；仅显示译文：用译文替换原文',
        [['bilingual', '双语对照'], ['replace', '仅显示译文']], 'replace', 'translate display bilingual'),
      choice('targetLang', '目标语言', '翻译结果使用的语言', [['zh-CN', '简体中文'], ['en', 'English']], 'zh-CN', 'language target'),
      choice('translateEngine', '翻译引擎', '自动：优先 Google，失败时改用微软翻译',
        [['auto', '自动'], ['google', 'Google'], ['edge', '微软']], 'auto', 'translate engine'),
      custom('proxy', '网络代理', '翻译请求经过的代理；自动探测会读取系统代理设置', 'proxyMode customProxyUrl proxy host password secret 密钥 自动探测 直连 保存 清除'),
      custom('cache', '翻译缓存', '已翻译的内容会缓存在本机，清除后重新翻译', 'translation clear cache 清除 缓存'),
      custom('manual', '手动粘贴试译', '粘贴一段文本，检查翻译与代理是否可用', 'manual translate paste 试译')
    ],
    roles: [
      custom('roles-manager', '编排角色与启动别名', '设置执行、方案审查与改动审查的代理/模型/思考等级，支持自定义执行角色与别名', 'roles manager agent model effort whenOrch nested costGuard aliases 角色 别名'),
      custom('catalog', '模型目录', '从 Magpie 与各代理重新读取可选的模型列表', 'catalog refresh magpie model 模型 目录 刷新')
    ],
    system: [
      custom('roles-file', '角色配置文件', '与外部 Agent 及 agent-helper 共用的单真源角色配置（agent-roles.json）', 'agent-roles.json roles helper 角色 路径 重置'),
      custom('connection', 'Orca 页面连接', '插件通过本机调试通道连接 Orca 界面，增强功能才能生效', 'CDP debug mount reconnect 调试 重新扫描 挂载 连接'),
      custom('shortcut', '调试快捷方式', '会修改桌面与开始菜单的 Orca 快捷方式，需重启 Orca 生效', 'shortcut patch restore 快捷方式 修补 恢复'),
      custom('migration', '配置备份与恢复', '导出为 JSON 文件备份，或从文件导入；代理密钥不会导出', 'settings export import reset backup json 配置 导入 导出 恢复 默认 重置')
    ]
  }

  const presets = {
    recommended: {
      label: '推荐方案',
      values: {
        enabled: true, claudeModelPicker: true, sleekScrollbar: true, autoExpandReasoning: true, chatScrollGuard: true,
        progressOrb: true, progressOrbMotion: 'auto', composerSpeedPill: true, statusBarQuotas: true, hideIdleOfficialQuotas: true,
        effortRheostatSound: false, composerContextRing: true, composerQuotaRing: true, composerIndicatorCompact: false
      }
    },
    restrained: { label: '精简方案', values: {} }
  }
  presets.restrained.values = { ...presets.recommended.values, claudeModelPicker: false, autoExpandReasoning: false, selectionTranslateFab: false, translateConsent: false }

  // 不在设置页逐项展示、但会出现在导入差异里的键
  const extraLabels = {
    enabled: '界面增强', pinnedComposerModels: '常用模型列表', customProxyUrl: '代理地址', proxyMode: '代理模式',
    dismissedAdoptHash: '已忽略工作树认领哈希'
  }
  const byKey = new Map()
  for (const list of Object.values(entries)) for (const entry of list) if (entry.key) byKey.set(entry.key, entry)

  function labelOf(key) { return byKey.get(key)?.label || extraLabels[key] || key }
  function valueText(key, value, copy) {
    if (typeof value === 'boolean') return value ? '开' : '关'
    const option = byKey.get(key)?.options?.find(([id]) => id === value)
    if (option) return option[1]
    if (key === 'proxyMode') return { auto: '自动探测', custom: '自定义', direct: '直连' }[value] || String(value)
    return String(value ?? '') || '空'
  }
  /** 计算 next 相对 current 将改变的项，只比较已知键。 */
  function diff(current, next) {
    const known = new Set([...byKey.keys(), ...Object.keys(extraLabels)])
    const changes = []
    for (const [key, value] of Object.entries(next || {})) {
      if (!known.has(key) || key === 'customProxyUrl') continue
      if (typeof value !== typeof (current?.[key] ?? value)) continue
      if (current?.[key] !== value) changes.push({ key, from: current?.[key], to: value })
    }
    return changes
  }

  globalThis.__orcaPtWsSettingsItems = { categories, entries, presets, labelOf, valueText, diff }
})()
