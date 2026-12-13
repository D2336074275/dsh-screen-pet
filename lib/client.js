window.__ModuleLoader__.load({
  id: 'dsh-screen-pet',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useState } = React

    const TOGGLES = [
      ['listen', '语音口令（听到「大肥鱼 / 小鱼」执行）'],
      ['pause', '播放中自动按暂停'],
      ['context', '上下文感知（看前台窗口）'],
      ['screen', '读画面文字（OCR，默认关）'],
      ['sensitive', '允许点敏感软件的安全按钮'],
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

      const onPickPack = useCallback(async (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = ''
        if (!file) return
        if (file.size > 64 * 1024 * 1024) { setMessage('语音包太大（上限 64MB）'); return }
        if (!/\.zip$/i.test(file.name)) { setMessage('请选 .zip 语音包'); return }
        setUploadBusy(true)
        setMessage('正在导入语音包…')
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          let bin = ''
          const step = 0x8000
          for (let i = 0; i < bytes.length; i += step) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step))
          }
          const res = await fetch('/dsh-screen-pet/voice-pack', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ filename: file.name, data: btoa(bin) }),
          })
          const out = await res.json()
          setMessage(out && out.ok ? '已导入「' + out.name + '」，去「说话出声」里选它' : (out?.message || '导入失败'))
        } catch {
          setMessage('导入失败（服务未响应）')
        } finally {
          setUploadBusy(false)
        }
      }, [])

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

      return React.createElement(
        'div',
        { style: box },
        React.createElement('div', { style: hint }, '改动立即生效，保存在 ~/.dsh/dsh-screen-pet/ 下；页面上只放常用开关。'),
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
        React.createElement('label', { style: { ...row, cursor: 'pointer' } },
          React.createElement('span', null, uploadBusy ? '处理中…' : pending ? '已识别：' + pending.name : '选择音频文件…'),
          React.createElement('input', {
            type: 'file',
            accept: 'audio/*',
            disabled: busy || uploadBusy,
            style: { display: 'none' },
            onChange: onPickFile,
          }),
        ),
        React.createElement('label', { style: { ...row, cursor: 'pointer' } },
          React.createElement('span', null, uploadBusy ? '处理中…' : '导入语音包（.zip，含 ref.wav + prompt.txt）'),
          React.createElement('input', {
            type: 'file',
            accept: '.zip',
            disabled: busy || uploadBusy,
            style: { display: 'none' },
            onChange: onPickPack,
          }),
        ),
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
