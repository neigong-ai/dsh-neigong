// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountAuthError, AccountForm } from '../src/client/account-form.js'
import { DesktopEntry } from '../src/client/desktop-entry.js'
import { createDesktopSession } from '../src/client/desktop-session.js'
import { EnterprisePanelView } from '../src/status-view.js'

afterEach(() => {
  cleanup()
})

describe('AccountForm SSO and registration resilience', () => {
  it('renders SSO login button when OIDC is enabled and shows confirmation code while waiting', async () => {
    let finishWait!: () => void
    const waitPromise = new Promise<void>(resolve => { finishWait = resolve })
    const browserLogin = {
      readAuthMethods: vi.fn(async () => ({ ldap: true, oidc: { name: '飞书 SSO' } })),
      startBrowserLogin: vi.fn(async () => ({
        id: 'flow-1',
        user_code: 'KQ7M-4XPD',
        verification_uri_complete: 'https://enterprise.example/device?code=KQ7M-4XPD',
      })),
      waitBrowserLogin: vi.fn(() => waitPromise),
      cancelBrowserLogin: vi.fn(async () => {}),
    }

    const page = render(
      <AccountForm
        readBase={async () => 'https://enterprise.example'}
        openServerEditor={vi.fn()}
        authenticate={vi.fn()}
        browserLogin={browserLogin}
      />,
    )

    const ssoBtn = await page.findByRole('button', { name: /使用 飞书 SSO 统一登录/ })
    expect(page.getByText('支持使用公司域账号直接登录。')).toBeTruthy()
    fireEvent.click(ssoBtn)

    await waitFor(() => {
      expect(page.getByText('KQ7M-4XPD')).toBeTruthy()
    })
    expect(browserLogin.startBrowserLogin).toHaveBeenCalledTimes(1)
    expect(browserLogin.waitBrowserLogin).toHaveBeenCalledWith('flow-1')

    finishWait()
    await waitFor(() => {
      expect(page.queryByText('KQ7M-4XPD')).toBeNull()
    })
  })

  it('auto-switches from register to login and preserves username after partial registration failure', async () => {
    const authenticate = vi.fn(async () => {
      throw new AccountAuthError('账号已注册，请直接输入密码登录以连接设备。', true)
    })

    const page = render(
      <AccountForm
        readBase={async () => 'https://enterprise.example'}
        openServerEditor={vi.fn()}
        authenticate={authenticate}
      />,
    )

    await waitFor(() => {
      expect(page.getByText('https://enterprise.example')).toBeTruthy()
    })

    fireEvent.click(page.getByRole('button', { name: '注册账号' }))
    fireEvent.change(page.getByPlaceholderText('企业用户名'), { target: { value: 'alice' } })
    fireEvent.change(page.getByPlaceholderText('至少 10 个字符'), { target: { value: 'StrongPass123!' } })
    fireEvent.change(page.getByPlaceholderText('输入管理员提供的邀请码'), { target: { value: 'INV-1234' } })
    fireEvent.submit(page.getByRole('button', { name: '注册并登录' }).closest('form')!)

    await waitFor(() => {
      expect(page.getByRole('heading', { name: '登录企业账号' })).toBeTruthy()
    })
    expect((page.getByPlaceholderText('企业用户名') as HTMLInputElement).value).toBe('alice')
    expect(page.getByRole('status').textContent).toContain('账号已注册')
  })

  it('offers one-click demo login when the server advertises demo credentials', async () => {
    const authenticate = vi.fn(async () => {})
    const browserLogin = {
      readAuthMethods: vi.fn(async () => ({
        ldap: false,
        oidc: null,
        demo: { username: 'admin', password: 'demo-password', reset: '每 2 小时' },
      })),
      startBrowserLogin: vi.fn(),
      waitBrowserLogin: vi.fn(),
      cancelBrowserLogin: vi.fn(async () => {}),
    }

    const page = render(
      <AccountForm
        readBase={async () => 'https://demo.example'}
        openServerEditor={vi.fn()}
        authenticate={authenticate}
        browserLogin={browserLogin}
      />,
    )

    const demoBtn = await page.findByRole('button', { name: '一键进入在线体验工作台' })
    fireEvent.click(demoBtn)

    await waitFor(() => {
      expect(authenticate).toHaveBeenCalledWith({
        mode: 'login',
        base: 'https://demo.example',
        username: 'admin',
        password: 'demo-password',
      })
    })
  })
})

describe('EnterprisePanelView logout button', () => {
  it('shows and triggers logout when connected', () => {
    const logout = vi.fn()
    const page = render(
      <EnterprisePanelView
        title="企业"
        state={{
          failed: false,
          data: {
            me: { username: 'alice', department: '研发部', token_prefix: 'ent_at_abc', owner: 'owner-1' },
            models: ['deepseek-chat'],
            default_model: 'deepseek-chat',
            version: '1.0.0',
          },
        }}
        actions={{ refresh: vi.fn(), doctor: vi.fn(), logout }}
        connectionControls={<div />}
      />,
    )

    const logoutBtn = page.getByRole('button', { name: '退出登录' })
    fireEvent.click(logoutBtn)
    expect(logout).toHaveBeenCalledTimes(1)
  })
})

describe('DesktopEntry Demo auto-login', () => {
  it('automatically signs in via demo credentials on first launch when enabled', async () => {
    const session = createDesktopSession(async () => ({ failure: { reason: 'auth' } }))
    const authenticate = vi.fn(async () => {})
    const browserLogin = {
      readAuthMethods: vi.fn(async () => ({
        ldap: false,
        oidc: null,
        demo: { username: 'admin', password: 'demo-password', reset: '每 2 小时' },
      })),
      startBrowserLogin: vi.fn(),
      waitBrowserLogin: vi.fn(),
      cancelBrowserLogin: vi.fn(async () => {}),
    }

    render(
      <DesktopEntry
        workspace={<div>workspace</div>}
        session={session}
        readBase={async () => 'https://demo.example'}
        saveBase={vi.fn()}
        authenticate={authenticate}
        browserLogin={browserLogin}
        demoAutoLogin={async () => true}
        isManualLogout={() => false}
      />,
    )

    await waitFor(() => {
      expect(authenticate).toHaveBeenCalledWith({
        mode: 'login',
        base: 'https://demo.example',
        username: 'admin',
        password: 'demo-password',
      })
    })
  })

  it('skips automatic demo login after explicit user logout', async () => {
    const session = createDesktopSession(async () => ({ failure: { reason: 'auth' } }))
    const authenticate = vi.fn(async () => {})
    const browserLogin = {
      readAuthMethods: vi.fn(async () => ({
        ldap: false,
        oidc: null,
        demo: { username: 'admin', password: 'demo-password' },
      })),
      startBrowserLogin: vi.fn(),
      waitBrowserLogin: vi.fn(),
      cancelBrowserLogin: vi.fn(async () => {}),
    }

    const page = render(
      <DesktopEntry
        workspace={<div>workspace</div>}
        session={session}
        readBase={async () => 'https://demo.example'}
        saveBase={vi.fn()}
        authenticate={authenticate}
        browserLogin={browserLogin}
        demoAutoLogin={async () => true}
        isManualLogout={() => true}
      />,
    )

    await page.findByRole('button', { name: '一键进入在线体验工作台' })
    expect(authenticate).not.toHaveBeenCalled()
  })

  it('skips demo auto-login and shows trial code + WeChat QR form when trial_code_required is true', async () => {
    const session = createDesktopSession(async () => ({ failure: { reason: 'auth' } }))
    const authenticate = vi.fn(async () => {})
    const browserLogin = {
      readAuthMethods: vi.fn(async () => ({
        ldap: false,
        oidc: null,
        demo: {
          username: 'admin',
          password: 'demo-password',
          trial_code_required: true,
          trial_budget_yuan: 5,
          group_passcode_enabled: true,
          feishu_qr_url: '/demo/feishu-qr.png',
          wechat_qr_url: '/demo/wechat-qr.png',
        },
      })),
      startBrowserLogin: vi.fn(),
      waitBrowserLogin: vi.fn(),
      cancelBrowserLogin: vi.fn(async () => {}),
    }

    const page = render(
      <DesktopEntry
        workspace={<div>workspace</div>}
        session={session}
        readBase={async () => 'https://demo.example'}
        saveBase={vi.fn()}
        authenticate={authenticate}
        browserLogin={browserLogin}
        demoAutoLogin={async () => true}
        isManualLogout={() => false}
      />,
    )

    const input = await page.findByPlaceholderText('输入微信获取的体验口令或专属体验码')
    const qr = await page.findByAltText('微信扫码获取体验口令')
    expect(qr.getAttribute('src')).toBe('https://demo.example/demo/wechat-qr.png')
    expect(authenticate).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'neigong2026' } })
    fireEvent.click(page.getByRole('button', { name: '立即进入工作台' }))
    await waitFor(() => {
      expect(authenticate).toHaveBeenCalledWith({
        mode: 'trial',
        base: 'https://demo.example',
        username: '',
        password: '',
        trial_code: 'NEIGONG2026',
      })
    })
  })
})
