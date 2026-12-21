window.__ModuleLoader__.load({
  id: 'dsh-screen-pet',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React

    const TOGGLES = [
      ['listen', '语音口令（听到「大肥鱼 / 小鱼」执行）'],
      ['pause', '播放中自动按暂停'],
      ['context', '上下文感知（看前台窗口）'],
      ['screen', '读画面文字（OCR，默认关）'],
      ['sensitive', '允许点敏感软件的安全按钮'],
      ['guard', '共享屏幕/远程控制时自动静音并暂停点击（默认开）'],
    ]

    const NAUGHTY = [
      ['off', '关闭（只陪伴，不漫游不触摸）'],
      ['roam', '只漫游（自己溜达，不点东西）'],
      ['full', '漫游 + 触摸（会戳屏幕上的东西）'],
    ]

    const VOICES = [
      ['off', '关闭（不说话）'],
      ['zh-CN-XiaoyiNeural', '晓伊（Edge，活泼）'],
      ['zh-CN-XiaoxiaoNeural', '晓晓（Edge，温柔）'],
      ['zh-TW-HsiaoChenNeural', '晓臻（Edge，台湾亲和）'],
      ['zh-TW-HsiaoYuNeural', '小优（Edge，台湾甜妹）'],
      ['zh-CN-XiaoxuanNeural', '大肥鱼（Edge，和 DSH 朗读同款）'],
      ['local:ssx', '孙尚香（本地克隆，进阶）'],
    ]

    const MONITOR = [
      ['off', '关闭'],
      ['1000', '实时（1 秒一帧）'],
      ['5000', '5 秒一帧'],
      ['10000', '10 秒一帧（默认）'],
      ['30000', '30 秒一帧'],
      ['60000', '60 秒一帧'],
    ]

    const SELF_TTL = [
      ['1', '1 小时'],
      ['6', '6 小时'],
      ['12', '12 小时'],
      ['24', '24 小时（默认）'],
      ['72', '3 天'],
      ['168', '7 天'],
      ['720', '30 天'],
      ['0', '不限'],
    ]

    const SELF_MAX = [
      ['0', '不限（默认）'],
      ['50', '50 条'],
      ['100', '100 条'],
      ['200', '200 条'],
      ['500', '500 条'],
      ['1000', '1000 条'],
    ]

    const DOCK_EDGES = [
      ['top', '屏幕上边'],
      ['bottom', '屏幕下边'],
      ['left', '屏幕左边'],
      ['right', '屏幕右边'],
    ]

    const box = {
      padding: '10px 18px 26px',
      maxWidth: 560,
      fontSize: 14,
      color: 'var(--dsw-alias-label-primary, #1f2329)',
    }
    const row = { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', cursor: 'pointer' }
    const hint = { opacity: 0.65, marginBottom: 10, lineHeight: 1.5 }
    const select = { marginLeft: 'auto', minWidth: 230 }
    const group = { marginTop: 6, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1, #eceef0)' }
    const caption = { opacity: 0.6, fontSize: 12, margin: '2px 0 4px' }

    function PetSettings() {
      const [config, setConfig] = useState(null)
      const [busy, setBusy] = useState(false)
      const [message, setMessage] = useState('')
      const [uploadBusy, setUploadBusy] = useState(false)
      const [pending, setPending] = useState(null)
      const [exportOpen, setExportOpen] = useState(false)
      const [exportIds, setExportIds] = useState([])
      const [imports, setImports] = useState([])
      const [packBusy, setPackBusy] = useState(false)
      const [warm, setWarm] = useState(null)
      const [voiceDrafts, setVoiceDrafts] = useState({})
      const [voiceSavingId, setVoiceSavingId] = useState('')
      const [dockIconBusy, setDockIconBusy] = useState(false)
      const voiceFileRef = useRef(null)
      const packFileRef = useRef(null)
      const dockIconFileRef = useRef(null)

      useEffect(() => {
        let alive = true
        fetch('/dsh-screen-pet/config')
          .then((res) => res.json())
          .then((data) => {
            if (alive && data && data.ok) setConfig(data.config)
            else if (alive) setMessage('读取设置失败')
          })
          .catch(() => {
            if (alive) setMessage('读取设置失败（服务未响应）')
          })
        return () => {
          alive = false
        }
      }, [])

      useEffect(() => {
        let alive = true
        const tick = () => {
          fetch('/dsh-screen-pet/warm')
            .then((res) => res.json())
            .then((data) => {
              if (alive && data && data.ok) setWarm(data.warm)
            })
            .catch(() => {})
          fetch('/dsh-screen-pet/config')
            .then((res) => res.json())
            .then((data) => {
              if (alive && data && data.ok) setConfig(data.config)
            })
            .catch(() => {})
        }
        tick()
        const timer = setInterval(tick, 2000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      const save = useCallback(async (patch) => {
        setBusy(true)
        try {
          const res = await fetch('/dsh-screen-pet/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          const data = await res.json()
          if (data && data.ok) {
            setConfig(data.config)
            setMessage('已保存，立即生效')
          } else {
            setMessage(data?.message || '保存失败')
          }
        } catch {
          setMessage('保存失败（服务未响应）')
        } finally {
          setBusy(false)
          setTimeout(() => setMessage(''), 2500)
        }
      }, [])

      const retryPetInstall = useCallback(async () => {
        setBusy(true)
        try {
          await fetch('/dsh-screen-pet/pet-install', { method: 'POST' })
          setMessage('正在安装宠物窗口（自动下载/解压），日志：~/.dsh/dsh-screen-pet/pet-install.log')
          const res = await fetch('/dsh-screen-pet/config')
          const data = await res.json()
          if (data && data.ok) setConfig(data.config)
        } catch {
          setMessage('重试失败（服务未响应）')
        } finally {
          setBusy(false)
        }
      }, [])

      const onPickFile = useCallback(async (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = ''
        if (!file) return
        if (file.size > 32 * 1024 * 1024) { setMessage('文件太大（上限 32MB）'); return }
        setUploadBusy(true)
        setMessage('正在上传并识别音色（几秒到半分钟）…')
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          let bin = ''
          const step = 0x8000
          for (let i = 0; i < bytes.length; i += step) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step))
          }
          const res = await fetch('/dsh-screen-pet/voice-upload', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ filename: file.name, data: btoa(bin) }),
          })
          const out = await res.json()
          if (out && out.ok) {
            setPending({ id: out.id, name: out.name || '新音色', text: out.text || '' })
            setMessage('音色识别完成，给它备注个名称')
          } else {
            setMessage(out?.message || '识别失败')
          }
        } catch {
          setMessage('上传失败（服务未响应）')
        } finally {
          setUploadBusy(false)
        }
      }, [])

      const readAsBase64 = async (file) => {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let bin = ''
        const step = 0x8000
        for (let i = 0; i < bytes.length; i += step) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step))
        }
        return btoa(bin)
      }

      const onPickPacks = useCallback(async (event) => {
        const files = Array.from((event.target.files) || [])
        event.target.value = ''
        if (!files.length) return
        setPackBusy(true)
        setMessage('正在解析语音包…')
        try {
          const next = []
          for (const file of files) {
            if (!/\.zip$/i.test(file.name)) { setMessage('跳过非 zip 文件：' + file.name); continue }
            if (file.size > 64 * 1024 * 1024) { setMessage('语音包太大（上限 64MB）：' + file.name); continue }
            const data = await readAsBase64(file)
            const res = await fetch('/dsh-screen-pet/voice-pack-parse', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ filename: file.name, data }),
            })
            const out = await res.json()
            if (!out || !out.ok) { setMessage(out?.message || ('解析失败：' + file.name)); continue }
            next.push({ token: out.token, filename: file.name, packs: out.packs.map((pack) => ({ ...pack, checked: true })) })
          }
          if (next.length) {
            setImports(next)
            const total = next.reduce((sum, group) => sum + group.packs.length, 0)
            setMessage('解析完成，共 ' + total + ' 个语音包，选好再导入')
          }
        } catch {
          setMessage('解析失败（服务未响应）')
        } finally {
          setPackBusy(false)
        }
      }, [])

      const toggleImportPack = useCallback((token, key, checked) => {
        setImports((groups) => groups.map((group) => {
          if (group.token !== token) return group
          return { ...group, packs: group.packs.map((pack) => (pack.key === key ? { ...pack, checked } : pack)) }
        }))
      }, [])

      const commitImport = useCallback(async () => {
        setPackBusy(true)
        try {
          let count = 0
          for (const group of imports) {
            const keys = group.packs.filter((pack) => pack.checked).map((pack) => pack.key)
            if (!keys.length) continue
            const res = await fetch('/dsh-screen-pet/voice-pack-commit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ token: group.token, keys }),
            })
            const out = await res.json()
            if (out && out.ok) count += out.imported.length
            else setMessage(out?.message || '导入失败')
          }
          if (count) {
            setMessage('已导入 ' + count + ' 个语音包，去「说话出声」里选它')
            setImports([])
            const again = await fetch('/dsh-screen-pet/config').then((r) => r.json())
            if (again && again.ok) setConfig(again.config)
          }
        } catch {
          setMessage('导入失败（服务未响应）')
        } finally {
          setPackBusy(false)
          setTimeout(() => setMessage(''), 4000)
        }
      }, [imports])

      const doExport = useCallback(async () => {
        setPackBusy(true)
        setMessage('正在打包…')
        try {
          const res = await fetch('/dsh-screen-pet/voice-pack-export', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ids: exportIds.filter((id) => id !== '__builtin__'),
              builtin: exportIds.includes('__builtin__'),
            }),
          })
          const out = await res.json()
          if (!out || !out.ok) { setMessage(out?.message || '导出失败'); return }
          const bin = atob(out.data)
          const bytes = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
          const blob = new Blob([bytes], { type: 'application/zip' })
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = out.filename || 'voice-packs.zip'
          document.body.appendChild(link)
          link.click()
          link.remove()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          setMessage('已导出 ' + out.count + ' 个语音包（' + out.filename + '）')
        } catch {
          setMessage('导出失败（服务未响应）')
        } finally {
          setPackBusy(false)
          setTimeout(() => setMessage(''), 4000)
        }
      }, [exportIds])

      const saveVoiceName = useCallback(async () => {
        if (!pending || !pending.name.trim()) return
        setUploadBusy(true)
        try {
          const res = await fetch('/dsh-screen-pet/voice-name', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: pending.id, name: pending.name.trim(), prompt: (pending.text || '').trim() }),
          })
          const out = await res.json()
          if (out && out.ok) {
            setPending(null)
            setMessage('已保存，可在「说话出声」里选它')
            const again = await fetch('/dsh-screen-pet/config').then((r) => r.json())
            if (again && again.ok) setConfig(again.config)
          } else {
            setMessage(out?.message || '保存失败')
          }
        } catch {
          setMessage('保存失败（服务未响应）')
        } finally {
          setUploadBusy(false)
          setTimeout(() => setMessage(''), 3000)
        }
      }, [pending])

      const saveCustomVoice = useCallback(async (item, text) => {
        setVoiceSavingId(item.id)
        try {
          const res = await fetch('/dsh-screen-pet/voice-name', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: item.id, name: item.name, prompt: String(text ?? '').trim() }),
          })
          const out = await res.json()
          if (out && out.ok) {
            setVoiceDrafts((prev) => {
              const next = { ...prev }
              delete next[item.id]
              return next
            })
            setMessage('台词已保存，之后的朗读会用新台词')
            const again = await fetch('/dsh-screen-pet/config').then((r) => r.json())
            if (again && again.ok) setConfig(again.config)
          } else {
            setMessage(out?.message || '保存失败')
          }
        } catch {
          setMessage('保存失败（服务未响应）')
        } finally {
          setVoiceSavingId('')
          setTimeout(() => setMessage(''), 3000)
        }
      }, [])

      const deleteCustomVoice = useCallback(async (item) => {
        if (!window.confirm('删除语音包「' + (item.name || item.id) + '」？删除后需要重新导入。')) return
        setVoiceSavingId(item.id)
        try {
          const res = await fetch('/dsh-screen-pet/voice-delete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: item.id }),
          })
          const out = await res.json()
          if (out && out.ok) {
            setVoiceDrafts((prev) => {
              const next = { ...prev }
              delete next[item.id]
              return next
            })
            setMessage('已删除语音包：' + (out.name || item.name || item.id))
            const again = await fetch('/dsh-screen-pet/config').then((r) => r.json())
            if (again && again.ok) setConfig(again.config)
          } else {
            setMessage(out?.message || '删除失败')
          }
        } catch {
          setMessage('删除失败（服务未响应）')
        } finally {
          setVoiceSavingId('')
          setTimeout(() => setMessage(''), 3000)
        }
      }, [])

      const onPickDockIcon = useCallback(async (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = ''
        if (!file) return
        setDockIconBusy(true)
        try {
          const data = await readAsBase64(file)
          const res = await fetch('/dsh-screen-pet/dock-icon', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ filename: file.name, data }),
          })
          const out = await res.json()
          if (out && out.ok) {
            setMessage('停靠图标已更新')
            const again = await fetch('/dsh-screen-pet/config').then((r) => r.json())
            if (again && again.ok) setConfig(again.config)
          } else {
            setMessage(out?.message || '图标保存失败')
          }
        } catch {
          setMessage('图标保存失败（服务未响应）')
        } finally {
          setDockIconBusy(false)
          setTimeout(() => setMessage(''), 3000)
        }
      }, [])

      const restoreFromDock = useCallback(async () => {
        try {
          await fetch('/dsh-screen-pet/dock/undock', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
          const again = await fetch('/dsh-screen-pet/config').then((r) => r.json())
          if (again && again.ok) setConfig(again.config)
          setMessage('已恢复桌宠')
        } catch {
          setMessage('恢复失败（服务未响应）')
        }
        setTimeout(() => setMessage(''), 3000)
      }, [])

      if (!config) {
        return React.createElement('div', { style: box }, message || '加载中…')
      }

      const toggle = ([key, label]) =>
        React.createElement(
          'label',
          { key, style: row },
          React.createElement('input', {
            type: 'checkbox',
            checked: Boolean(config[key]),
            disabled: busy,
            onChange: (event) => save({ [key]: event.target.checked }),
          }),
          React.createElement('span', null, label),
        )

      const choice = (key, label, options, value, onChange) =>
        React.createElement(
          'label',
          { key, style: { ...row, cursor: 'default' } },
          React.createElement('span', null, label),
          React.createElement(
            'select',
            { value, disabled: busy, onChange: (event) => onChange(event.target.value), style: select },
            options.map(([v, text]) => React.createElement('option', { key: v, value: v }, text)),
          ),
        )

      const naughty = config.naughty || (config.enabled ? (config.touchEnabled === false ? 'roam' : 'full') : 'off')
      const voice = config.voice === false ? 'off' : config.voiceName || 'zh-CN-XiaoyiNeural'
      const voices = VOICES.concat(
        (config.customVoices || [])
          .filter((item) => item && item.id)
          .map((item) => ['local:' + item.id, (item.name || '自定义音色') + '（自定义，本地）']),
      )
      const monitor = config.monitor ? String(config.monitorIntervalMs || 10000) : 'off'
      const exportable = (config.customVoices || []).concat(
        config.builtinVoice && config.builtinVoice.available !== false
          ? [{ id: '__builtin__', name: config.builtinVoice.name || '孙尚香（内置克隆）' }]
          : [],
      )

      return React.createElement(
        'div',
        { style: box },
        React.createElement('div', { style: hint }, '改动立即生效，保存在 ~/.dsh/dsh-screen-pet/ 下；页面上只放常用开关。'),
        config.guardActive
          ? React.createElement('div', { style: { ...hint, color: '#ffb86b' } },
              '正在共享屏幕 / 远程控制（' + ((config.guardReasons || []).join(', ') || '检测到') + '）：语音已静音，桌面点击已暂停。')
          : null,
        config.hw && config.hw.level && config.hw.level !== 'ok'
          ? React.createElement('div', { style: { ...hint, color: config.hw.level === 'heavy' ? '#ffb86b' : '#ff8a8a' } },
              (config.hw.gpu ? config.hw.gpu + ' · ' : '') + (config.hw.hint || ''),
            )
          : null,
        config.petInstall && !config.petInstall.ok
          ? React.createElement('div', { style: { ...hint, color: '#ffb86b' } },
              '宠物窗口（dsh-pet）还没装好：' + (config.petInstall.present ? '缺 bundle 登记' : '没找到 node_modules/dsh-pet') + '。',
              React.createElement('button', { type: 'button', onClick: retryPetInstall, disabled: busy, style: { marginLeft: 8 } }, '重试安装'),
              React.createElement('div', { style: { ...hint, opacity: 0.6, marginTop: 4 } }, '日志：~/.dsh/dsh-screen-pet/pet-install.log'),
            )
          : null,
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '调皮模式（漫游 / 触摸可以分开选）')),
        choice('naughty', '调皮模式', NAUGHTY, naughty, (value) => save({ naughty: value })),
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '说话出声（进阶：可换本地语音包）')),
        choice('voice', '说话出声', voices, voice, (value) => save({ voice: value })),
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '自定义音色（上传不超过 2 分钟的音频，自动识别音色）')),
        React.createElement('div', { style: { ...row, cursor: 'default', flexWrap: 'wrap' } },
          React.createElement('button', {
            type: 'button',
            disabled: busy || uploadBusy,
            onClick: () => { if (voiceFileRef.current) voiceFileRef.current.click() },
          }, uploadBusy ? '处理中…' : '选择音频文件…'),
          React.createElement('input', {
            ref: voiceFileRef,
            type: 'file',
            accept: 'audio/*',
            disabled: busy || uploadBusy,
            style: { display: 'none' },
            onChange: onPickFile,
          }),
          pending
            ? React.createElement('span', { style: { opacity: 0.6, fontSize: 12 } }, '已识别：' + pending.name)
            : null,
        ),
        React.createElement('div', { style: { ...row, cursor: 'default', flexWrap: 'wrap' } },
          React.createElement('button', {
            type: 'button',
            disabled: busy || packBusy,
            onClick: () => { if (packFileRef.current) packFileRef.current.click() },
          }, packBusy ? '处理中…' : '导入语音包…'),
          React.createElement('input', {
            ref: packFileRef,
            type: 'file',
            accept: '.zip',
            multiple: true,
            disabled: busy || packBusy,
            style: { display: 'none' },
            onChange: onPickPacks,
          }),
          React.createElement('span', { style: { opacity: 0.6, fontSize: 12 } },
            '可多选 .zip，下一个步骤里勾选要哪些'),
        ),
        React.createElement('div', { style: { ...row, cursor: 'default', flexWrap: 'wrap' } },
          React.createElement('button', {
            type: 'button',
            disabled: busy || packBusy || !exportable.length,
            onClick: () => {
              setExportOpen(!exportOpen)
              setExportIds(exportable.map((item) => item.id))
            },
          }, exportOpen ? '收起导出' : '导出语音包…'),
          React.createElement('span', { style: { opacity: 0.6, fontSize: 12 } },
            exportable.length ? '可多选，导出成一个 zip（含 ref.wav + prompt.txt）' : '还没有可导出的语音包'),
        ),
        exportOpen
          ? React.createElement('div', { style: { padding: '4px 0 8px 6px' } },
              exportable.map((item) =>
                React.createElement('label', { key: item.id, style: { ...row, padding: '4px 0' } },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: exportIds.includes(item.id),
                    disabled: packBusy,
                    onChange: (event) => {
                      setExportIds(event.target.checked
                        ? exportIds.concat([item.id])
                        : exportIds.filter((id) => id !== item.id))
                    },
                  }),
                  React.createElement('span', null, item.name || item.id),
                ),
              ),
              React.createElement('div', { style: { ...row, justifyContent: 'flex-end' } },
                React.createElement('button', {
                  type: 'button',
                  disabled: packBusy || !exportIds.length,
                  onClick: doExport,
                }, packBusy ? '打包中…' : '导出选中（' + exportIds.length + '）'),
              ),
            )
          : null,
        imports.length
          ? React.createElement('div', { style: { padding: '4px 0 8px 6px' } },
              React.createElement('div', { style: caption }, '从包里挑要导入的语音包：'),
              imports.flatMap((group) =>
                group.packs.map((pack) =>
                  React.createElement('label', { key: group.token + ':' + pack.key, style: { ...row, padding: '4px 0' } },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: pack.checked,
                      disabled: packBusy,
                      onChange: (event) => toggleImportPack(group.token, pack.key, event.target.checked),
                    }),
                    React.createElement('span', null,
                      (pack.name || pack.key || '语音包') + '（' + Math.max(1, Math.round((pack.bytes || 0) / 1024)) + ' KB）'),
                  ),
                ),
              ),
              React.createElement('div', { style: { ...row, justifyContent: 'flex-end' } },
                React.createElement('button', { type: 'button', disabled: packBusy, onClick: commitImport },
                  packBusy ? '导入中…' : '导入选中的 ' + imports.reduce((sum, group) => sum + group.packs.filter((pack) => pack.checked).length, 0) + ' 个'),
              ),
            )
          : null,
        warm
          ? warm.running
            ? React.createElement('div', { style: { ...hint, color: '#4c9aff' } },
                '语音包预渲染中：' + (warm.done || 0) + '/' + (warm.total || 0) + '（完成后会提示）')
            : warm.finishedAt && Date.now() - warm.finishedAt < 120000
              ? React.createElement('div', { style: { ...hint, color: '#39b55a' } },
                  '语音包预渲染完成：' + (warm.done || 0) + ' 句已缓存，点击会直接出声')
              : null
          : null,
        pending
          ? React.createElement('div', null,
              React.createElement('label', { style: { ...row, cursor: 'default' } },
                React.createElement('span', null, '备注名称'),
                React.createElement('input', {
                  type: 'text',
                  value: pending.name,
                  disabled: uploadBusy,
                  onChange: (event) => setPending({ ...pending, name: event.target.value }),
                  style: { marginLeft: 'auto', width: 180 },
                }),
              ),
              React.createElement('label', { style: { ...row, cursor: 'default' } },
                React.createElement('span', null, '参考台词（音频里说的话，可改）'),
                React.createElement('input', {
                  type: 'text',
                  value: pending.text || '',
                  disabled: uploadBusy,
                  onChange: (event) => setPending({ ...pending, text: event.target.value }),
                  style: { marginLeft: 'auto', width: 220 },
                }),
              ),
              React.createElement('div', { style: { ...row, justifyContent: 'flex-end' } },
                React.createElement('button', { type: 'button', onClick: saveVoiceName, disabled: uploadBusy || !pending.name.trim() }, '保存'),
              ),
            )
          : null,
        (config.customVoices || []).length
          ? React.createElement('div', { style: group },
              React.createElement('div', { style: caption }, '自定义语音包（台词可预览，修改后点保存才生效）'),
              (config.customVoices || []).map((item) => {
                const draft = Object.prototype.hasOwnProperty.call(voiceDrafts, item.id) ? voiceDrafts[item.id] : (item.prompt || '')
                const dirty = draft !== (item.prompt || '')
                return React.createElement('div', { key: item.id, style: { padding: '6px 0', borderTop: '1px dashed var(--dsw-alias-border-l1, #eceef0)' } },
                  React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                    React.createElement('span', { style: { fontWeight: 500 } }, item.name || item.id),
                    React.createElement('span', { style: { opacity: 0.55, fontSize: 12 } }, dirty ? '有未保存的修改' : '台词已保存'),
                  ),
                  React.createElement('textarea', {
                    value: draft,
                    rows: 2,
                    disabled: busy || voiceSavingId !== '',
                    placeholder: '参考台词（音频里说的话）',
                    onChange: (event) => setVoiceDrafts({ ...voiceDrafts, [item.id]: event.target.value }),
                    style: { width: '100%', marginTop: 4, resize: 'vertical', fontFamily: 'inherit' },
                  }),
                  React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 } },
                    React.createElement('button', {
                      type: 'button',
                      disabled: busy || voiceSavingId !== '' || !dirty,
                      onClick: () => saveCustomVoice(item, draft),
                    }, voiceSavingId === item.id ? '保存中…' : '保存台词'),
                    React.createElement('button', {
                      type: 'button',
                      disabled: busy || voiceSavingId !== '',
                      onClick: () => deleteCustomVoice(item),
                    }, '删除'),
                  ),
                )
              }),
            )
          : null,
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '音量')),
        React.createElement('label', { style: { ...row, cursor: 'default' } },
          React.createElement('span', null, '语音音量'),
          React.createElement('input', {
            type: 'range',
            min: 0,
            max: 100,
            step: 5,
            value: Math.round((typeof config.volume === 'number' ? config.volume : 1) * 100),
            disabled: busy,
            onChange: (event) => save({ volume: Number(event.target.value) / 100 }),
            style: { marginLeft: 'auto', width: 200 },
          }),
          React.createElement('span', { style: { width: 48, textAlign: 'right', opacity: 0.75 } }, Math.round((typeof config.volume === 'number' ? config.volume : 1) * 100) + '%'),
        ),
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '自主意识（记得自己做过的事，会主动提起）')),
        toggle(['selfAware', '记忆（记住自己做过什么）']),
        choice('selfTtlHours', '记忆保留时长', SELF_TTL, String(typeof config.selfTtlHours === 'number' ? config.selfTtlHours : 24), (value) => save({ selfTtlHours: Number(value) })),
        choice('selfMaxEvents', '最多保留条数', SELF_MAX, String(typeof config.selfMaxEvents === 'number' ? config.selfMaxEvents : 0), (value) => save({ selfMaxEvents: Number(value) })),
        toggle(['selfChat', '主动提旧事（闲聊时说起刚才的事）']),
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '陪伴')),
        toggle(['ambient', '自动关怀（闲置时开软件 / 暂停媒体）']),
        toggle(['uacAuto', 'UAC 自动同意（提权不弹窗）']),
        TOGGLES.map(toggle),
        React.createElement('div', { style: { ...row, cursor: 'default' } }, React.createElement('span', null, '隐私等级'),
          React.createElement(
            'select',
            {
              value: config.privacy,
              disabled: busy,
              onChange: (event) => save({ privacy: Number(event.target.value) }),
              style: select,
            },
            React.createElement('option', { value: 1 }, '1 · 只点桌面空白（最安全）'),
            React.createElement('option', { value: 2 }, '2 · 只点它身边的安全按钮'),
            React.createElement('option', { value: 3 }, '3 · 只点它身边的按钮（放宽）'),
          ),
        ),
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '固定位置（默认关闭；打开后先设定位置）')),
        toggle(['dock', '固定位置停靠（停靠时不发声、不点击）']),
        config.dock
          ? (!config.dockConfigured
              ? React.createElement('div', { style: { ...hint, color: '#4c9aff' } },
                  '请先设定位置：把桌宠拖到屏幕四边松手即停靠（拖动时会显示目标图标）；也可以调下面的边缘/沿边位置后点「确认位置」或直接点边缘图标停靠。设定完成前图标强制显示，不受透明度影响。')
              : config.dockActive
                ? React.createElement('div', { style: { ...hint, color: '#4c9aff' } },
                    '当前已停靠（' + (config.dockEdge || 'right') + '）：不发声、不点击。点屏幕边缘的图标，或在下面点「恢复桌宠」把它叫回来。')
                : React.createElement('div', { style: hint },
                    config.dockPositionMode === 'follow'
                      ? '位置已设定。把桌宠拖到屏幕四边松手即停靠，松手位置决定图标位置；拖动时会显示目标图标。'
                      : '位置已固定。把桌宠拖到停靠图标处的旋涡里松手即停靠，图标始终待在下面的边缘/沿边位置；拖动时不会跟着移动。'))
          : React.createElement('div', { style: hint },
              '打开后图标会立即显示；先把桌宠拖到屏幕四边设定位置。'),
        React.createElement('div', { style: { ...row, cursor: 'default' } },
          React.createElement('span', null, '停靠位置'),
          React.createElement(
            'select',
            {
              value: config.dockPositionMode === 'follow' ? 'follow' : 'fixed',
              disabled: busy,
              onChange: (event) => save({ dockPositionMode: event.target.value }),
              style: select,
            },
            React.createElement('option', { value: 'fixed' }, '固定位置（用下方边缘/沿边位置，拖桌宠不会改）'),
            React.createElement('option', { value: 'follow' }, '跟随桌宠停靠（松手的位置）'),
          ),
        ),
        React.createElement('div', { style: { ...row, cursor: 'default' } },
          React.createElement('span', null, '停靠边缘'),
          React.createElement(
            'select',
            {
              value: config.dockEdge || 'right',
              disabled: busy,
              onChange: (event) => save({ dockEdge: event.target.value }),
              style: select,
            },
            DOCK_EDGES.map(([v, text]) => React.createElement('option', { key: v, value: v }, text)),
          ),
        ),
        React.createElement('label', { style: { ...row, cursor: 'default' } },
          React.createElement('span', null, '沿边位置'),
          React.createElement('input', {
            type: 'range',
            min: 0,
            max: 100,
            step: 5,
            value: Math.round((typeof config.dockOffset === 'number' ? config.dockOffset : 0.5) * 100),
            disabled: busy,
            onChange: (event) => save({ dockOffset: Number(event.target.value) / 100 }),
            style: { marginLeft: 'auto', width: 200 },
          }),
          React.createElement('span', { style: { width: 48, textAlign: 'right', opacity: 0.75 } }, Math.round((typeof config.dockOffset === 'number' ? config.dockOffset : 0.5) * 100) + '%'),
        ),
        React.createElement('label', { style: { ...row, cursor: 'default' } },
          React.createElement('span', null, '图标大小'),
          React.createElement('input', {
            type: 'range',
            min: 16,
            max: 128,
            step: 4,
            value: typeof config.dockIconSize === 'number' ? config.dockIconSize : 64,
            disabled: busy,
            onChange: (event) => save({ dockIconSize: Number(event.target.value) }),
            style: { marginLeft: 'auto', width: 200 },
          }),
          React.createElement('span', { style: { width: 48, textAlign: 'right', opacity: 0.75 } }, String(typeof config.dockIconSize === 'number' ? config.dockIconSize : 64) + 'px'),
        ),
        React.createElement('label', { style: { ...row, cursor: 'default' } },
          React.createElement('span', null, '图标透明度（0% = 鼠标碰到才显示）'),
          React.createElement('input', {
            type: 'range',
            min: 0,
            max: 100,
            step: 5,
            value: Math.round((typeof config.dockIconOpacity === 'number' ? config.dockIconOpacity : 0) * 100),
            disabled: busy,
            onChange: (event) => save({ dockIconOpacity: Number(event.target.value) / 100 }),
            style: { marginLeft: 'auto', width: 200 },
          }),
          React.createElement('span', { style: { width: 48, textAlign: 'right', opacity: 0.75 } }, Math.round((typeof config.dockIconOpacity === 'number' ? config.dockIconOpacity : 0) * 100) + '%'),
        ),
        React.createElement('div', { style: { ...row, cursor: 'default', flexWrap: 'wrap' } },
          React.createElement('button', {
            type: 'button',
            disabled: busy || dockIconBusy,
            onClick: () => { if (dockIconFileRef.current) dockIconFileRef.current.click() },
          }, dockIconBusy ? '处理中…' : '选择停靠图标…'),
          React.createElement('input', {
            ref: dockIconFileRef,
            type: 'file',
            accept: 'image/*',
            disabled: busy || dockIconBusy,
            style: { display: 'none' },
            onChange: onPickDockIcon,
          }),
          config.dockIconStamp
            ? React.createElement('img', {
                src: '/dsh-screen-pet/dock-icon?t=' + config.dockIconStamp,
                alt: '',
                style: { marginLeft: 'auto', width: 32, height: 32, objectFit: 'contain' },
              })
            : React.createElement('span', { style: { marginLeft: 'auto', opacity: 0.55, fontSize: 12 } }, '使用默认图标'),
        ),
        config.dockIconStamp
          ? React.createElement('div', { style: { ...row, justifyContent: 'flex-end' } },
              React.createElement('button', {
                type: 'button',
                disabled: busy,
                onClick: () => save({ dockIconReset: true }),
              }, '恢复默认图标'),
            )
          : null,
        config.dockActive
          ? React.createElement('div', { style: { ...row, justifyContent: 'flex-end' } },
              React.createElement('button', {
                type: 'button',
                disabled: busy,
                onClick: restoreFromDock,
              }, '恢复桌宠'),
            )
          : null,
        config.dock && !config.dockConfigured && !config.dockActive
          ? React.createElement('div', { style: { ...row, justifyContent: 'flex-end' } },
              React.createElement('button', {
                type: 'button',
                disabled: busy,
                onClick: () => save({ dockConfigured: true }),
              }, '用当前设置确认位置'),
            )
          : null,
        React.createElement('div', { style: group }, React.createElement('div', { style: caption }, '屏幕监控')),
        choice('monitor', '后台屏幕监控', MONITOR, monitor, (value) => save({ monitorSpeed: value })),
        message ? React.createElement('div', { style: { marginTop: 12, opacity: 0.8 } }, message) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', function* () {
          yield ctx.slots.register(
            {
              name: 'settings.section',
              id: 'pet-settings',
              order: 30,
              label: () => '桌宠伴侣',
            },
            PetSettings,
          )
        })
      },
    }
  },
})
