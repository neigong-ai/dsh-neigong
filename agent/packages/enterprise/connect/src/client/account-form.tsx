import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button, IconGlobeOutlineRegular, IconLinkOutlineRegular, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AccountRequest, AuthMethodsInfo, BrowserLoginStart } from '../types.js'
import css from './enterprise-settings.module.css'

export class AccountAuthError extends Error {
  constructor(message: string, readonly registered = false) {
    super(message)
  }
}

export interface BrowserLoginActions {
  readAuthMethods: () => Promise<AuthMethodsInfo>
  startBrowserLogin: () => Promise<BrowserLoginStart>
  waitBrowserLogin: (id: string) => Promise<void>
  cancelBrowserLogin: () => Promise<void>
}

interface AccountFormProps {
  readBase: () => Promise<string>
  openServerEditor: () => void
  authenticate: (request: AccountRequest) => Promise<void>
  browserLogin?: BrowserLoginActions
}

/** Shared desktop account form for the workbench, settings and enterprise panels. */
export function AccountForm({ readBase, openServerEditor, authenticate, browserLogin }: AccountFormProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [trialCode, setTrialCode] = useState('')
  const [base, setBase] = useState('')
  const [baseLoaded, setBaseLoaded] = useState(false)
  const [methods, setMethods] = useState<AuthMethodsInfo>({ ldap: false, oidc: null })
  const [ssoPending, setSsoPending] = useState<BrowserLoginStart | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const mounted = useRef(true)
  const registering = mode === 'register'

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      void browserLogin?.cancelBrowserLogin().catch(() => undefined)
    }
  }, [browserLogin])

  useEffect(() => {
    let active = true
    void readBase().then((value) => {
      if (!active) return
      setBase(value.trim())
      setBaseLoaded(true)
    }).catch(() => {
      if (!active) return
      setBaseLoaded(true)
      setError('无法读取企业服务器地址。')
    })
    return () => { active = false }
  }, [readBase, attempt])

  useEffect(() => {
    if (!base || !browserLogin) {
      setMethods({ ldap: false, oidc: null })
      return
    }
    let active = true
    void browserLogin.readAuthMethods().then((info) => {
      if (active) setMethods(info)
    }).catch(() => {
      if (active) setMethods({ ldap: false, oidc: null })
    })
    return () => { active = false }
  }, [base, browserLogin, attempt])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (running.current) return
    const fields = new FormData(event.currentTarget)
    const value = (name: string) => String(fields.get(name) ?? '')
    const submittedUsername = value('username').trim()
    running.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await authenticate({
        mode, base, username: submittedUsername, password: value('password'),
        ...(registering ? { invite_code: value('invite'), display_name: value('displayName') } : {}),
      })
    } catch (cause) {
      const registered = Boolean((cause as { registered?: boolean } | null)?.registered)
      const message = cause instanceof Error ? cause.message : '连接失败，请重试。'
      if (registered && mode === 'register') {
        setUsername(submittedUsername)
        setMode('login')
        setNotice(message)
      } else {
        setError(message)
      }
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const startSso = async () => {
    if (!browserLogin || running.current || !base) return
    running.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const challenge = await browserLogin.startBrowserLogin()
      if (!mounted.current) return
      setSsoPending(challenge)
      await browserLogin.waitBrowserLogin(challenge.id)
    } catch (cause) {
      if (!mounted.current) return
      const message = cause instanceof Error ? cause.message : '统一登录失败，请重试。'
      if (message !== '设备登录已取消') setError(message)
    } finally {
      running.current = false
      if (mounted.current) {
        setSsoPending(null)
        setBusy(false)
      }
    }
  }

  const cancelSso = () => {
    setSsoPending(null)
    void browserLogin?.cancelBrowserLogin().catch(() => undefined)
  }

  const enterDemo = async () => {
    const demo = methods.demo
    if (!demo || running.current || !base) return
    running.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await authenticate({ mode: 'login', base, username: demo.username, password: demo.password })
    } catch (cause) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : '体验登录失败，请重试。')
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const submitTrial = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (running.current || !base) return
    const code = trialCode.trim().toUpperCase()
    if (!code) {
      setError('请输入体验口令或专属体验码（微信扫码获取）。')
      return
    }
    running.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await authenticate({ mode: 'trial', base, username: '', password: '', trial_code: code })
    } catch (cause) {
      if (!mounted.current) return
      setError(cause instanceof Error ? cause.message : '体验码验证失败，请重试。')
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const switchTo = (next: typeof mode) => {
    setMode(next)
    setError('')
    setNotice('')
  }

  const editServer = () => {
    try { openServerEditor() } catch { setError('暂时无法打开企业连接设置。') }
  }

  const unconfigured = baseLoaded && !base
  const trialMode = Boolean(!registering && methods.demo?.trial_code_required && base)
  const resolveUrl = (u?: string) => (u && base ? (u.startsWith('http') ? u : `${base.replace(/\/+$/, '')}${u}`) : '')
  const wechatQrSrc = resolveUrl(methods.demo?.wechat_qr_url)

  return <section className={css.auth} aria-label="企业账号">
    {unconfigured && <div className={css.setupCallout}>
      <div className={css.setupHead}>
        <span className={css.setupIcon} aria-hidden="true"><IconLinkOutlineRegular size={16} /></span>
        <div className={css.setupCopy}>
          <strong>尚未配置企业服务器</strong>
          <p>请先填写管理员提供的服务器地址，再登录同步企业能力。</p>
        </div>
      </div>
      <div className={css.setupActions}>
        <Button variant="outline" size="sm" disabled={busy} onClick={editServer}>设置服务器地址</Button>
        {error && <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setError(''); setAttempt(v => v + 1) }}>重试连接</Button>}
      </div>
    </div>}
    <header className={css.authHeading}>
      <h2>{trialMode ? '输入体验口令' : registering ? '注册企业账号' : '登录企业账号'}</h2>
      {!trialMode && <button type="button" className={css.switchMode} disabled={busy}
        onClick={() => switchTo(mode === 'login' ? 'register' : 'login')}>{mode === 'login' ? '注册账号' : '返回登录'}</button>}
    </header>
    {trialMode ? (
      <>
        <form onSubmit={submitTrial} className={css.authForm}>
          <label>
            体验口令 / 专属体验码
            <Input
              name="trialCode"
              required
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="输入微信获取的体验口令或专属体验码"
              value={trialCode}
              onChange={event => setTrialCode(event.target.value)}
            />
          </label>
          {notice && <p role="status" className={css.authNotice}>{notice}</p>}
          {error && <p role="alert" className={css.error}>{error}</p>}
          <Button className={css.authSubmit} type="submit" variant="primary" disabled={busy || !trialCode.trim()}>
            {busy ? '正在开通体验账号…' : '立即进入工作台'}
          </Button>
        </form>
        {wechatQrSrc && (
          <div className={css.trialQrCard}>
            <div className={css.trialQrFrame}>
              <img
                src={wechatQrSrc}
                alt="微信扫码获取体验口令"
                className={css.trialQrImg}
              />
            </div>
            <div className={css.trialQrCopy}>
              <strong>微信扫码获取体验口令</strong>
              <span className={css.trialQrBadge}>备注「内功台」· 自动开通</span>
              <p>
                扫码添加微信获取体验口令填入上方，即自动开通独立体验账号并解锁 NocoDB / Gitea 等 6 大真实 AI 工作台。
              </p>
            </div>
          </div>
        )}
        <details className={css.trialManual}>
          <summary>使用企业内部账号密码登录</summary>
          <form key={mode} onSubmit={submit} className={css.authForm}>
            <label>用户名<Input name="username" required autoComplete="username" autoCapitalize="none" spellCheck={false}
              placeholder="企业用户名" value={username} onChange={event => setUsername(event.target.value)} /></label>
            <label>密码<Input name="password" type="password" required autoComplete="current-password" placeholder="输入密码" /></label>
            <Button className={css.authSubmit} type="submit" variant="outline" disabled={busy || !base}>
              {busy ? '正在处理…' : '登录'}
            </Button>
          </form>
        </details>
      </>
    ) : (
      <>
        {!registering && methods.demo && base && !ssoPending && (
          <>
            <Button
              type="button"
              variant="primary"
              className={css.ssoButton}
              disabled={busy}
              onClick={() => { void enterDemo() }}
            >
              {busy ? '正在进入体验工作台…' : '一键进入在线体验工作台'}
            </Button>
            <p className={css.hint}>
              已预置 NocoDB / Gitea 等真实企业应用与零成本演示模型{methods.demo.reset ? `（${methods.demo.reset}自动重置）` : ''}。
            </p>
            <div className={css.authDivider}><span>或使用账号密码登录</span></div>
          </>
        )}
        {!registering && methods.oidc && base && (
          ssoPending ? (
            <div className={css.ssoWaiting} role="status">
              <div className={css.ssoCopy}>
                <strong>正在等待浏览器完成 {methods.oidc.name} 登录</strong>
                <p>请在弹出的浏览器页面核对下方确认码并点击同意：</p>
              </div>
              <code className={css.ssoCode}>{ssoPending.user_code}</code>
              <div className={css.ssoActions}>
                <a className={css.ssoLink} href={ssoPending.verification_uri_complete} target="_blank" rel="noreferrer">
                  重新打开浏览器
                </a>
                <Button type="button" variant="ghost" size="sm" onClick={cancelSso}>取消</Button>
              </div>
            </div>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                className={css.ssoButton}
                icon={<IconGlobeOutlineRegular size={15} aria-hidden="true" />}
                disabled={busy}
                onClick={() => { void startSso() }}
              >
                使用 {methods.oidc.name} 统一登录
              </Button>
              <div className={css.authDivider}><span>或使用账号密码登录</span></div>
            </>
          )
        )}
        <form key={mode} onSubmit={submit} className={`${css.authForm}${unconfigured ? ` ${css.authFormDim}` : ''}`}>
          <label>用户名<Input name="username" required autoComplete="username" autoCapitalize="none" spellCheck={false}
            placeholder="企业用户名" value={username} onChange={event => setUsername(event.target.value)} /></label>
          {registering && <label>显示名称（选填）<Input name="displayName" autoComplete="nickname" /></label>}
          <label>密码<Input name="password" type="password" required minLength={registering ? 10 : undefined}
            autoComplete={registering ? 'new-password' : 'current-password'} placeholder={registering ? '至少 10 个字符' : '输入密码'} /></label>
          {registering && <label>邀请码<Input name="invite" required autoComplete="off" spellCheck={false} placeholder="输入管理员提供的邀请码" /></label>}
          {notice && <p role="status" className={css.authNotice}>{notice}</p>}
          {error && <p role="alert" className={css.error}>{error}</p>}
          <Button className={css.authSubmit} type="submit" variant="primary" disabled={busy || !base}>
            {busy ? '正在处理…' : registering ? '注册并登录' : '登录'}
          </Button>
          {!registering && methods.ldap && <p className={css.hint}>支持使用公司域账号直接登录。</p>}
        </form>
      </>
    )}
    {base && <p className={css.authServer}><span>企业服务器</span>
      <a href="#ent-base" title="修改服务器地址" aria-label={`修改企业服务器地址：${base}`}
        onClick={(event) => {
          event.preventDefault()
          editServer()
        }}><bdi>{base}</bdi></a>
    </p>}
  </section>
}
