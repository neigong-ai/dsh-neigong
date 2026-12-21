/**
 * 瀚海数据股份有限公司 — Odoo 17 财务与费控 ERP 幂等初始化器
 *
 * 功能：
 * 1. 自动检测 `vast_odoo` 数据库是否已完成模块初始化；若未初始化则在容器内以独立端口
 *    (--http-port=8079 --gevent-port=8073) 安装 base,sale_management,account,l10n_cn,hr_expense
 *    及简体中文语言包 (zh_CN)，随后重启容器并等待服务就绪。
 * 2. 通过标准 Odoo JSON-RPC (`/jsonrpc`) 幂等灌入：
 *    - 瀚海数据股份有限公司主账套（CNY / zh_CN / 中国会计科目表）
 *    - 10 个部门 + 部门费控预算计划 + 10 个差旅费分析账户（华东 250万 / 216万 = 86.40% 触及 85% 红线）
 *    - 员工与系统账号（含已停用离职员工 zhaogang active=false 与无部门实习生 wuxin）
 *    - VastDB G100 销售服务产品与差旅费报销科目产品
 *    - 24 家政企大客户 + 核心合同客户档案
 *    - 带 `[部门] 合同号 | 简称` 标签的销售订单与已过账逾期应收发票（华东/华北/华南跨部门隔离）
 *    - 6 笔历史差旅费用单
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMPANY, CUSTOMERS, DEPARTMENTS, EMPLOYEES, SPOTLIGHT_EMPLOYEES } from '../shared/roster.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isoDateDaysAgo(daysAgo) {
  const d = new Date(Date.now() - daysAgo * 86_400_000)
  return d.toISOString().slice(0, 10)
}

class OdooRpcClient {
  constructor({ odooUrl, db }) {
    this.odooUrl = odooUrl.replace(/\/+$/, '')
    this.db = db
    this.uid = null
    this.password = null
    this._reqId = 1
  }

  async rpc(service, method, args) {
    const id = this._reqId++
    const resp = await fetch(`${this.odooUrl}/jsonrpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'call',
        params: { service, method, args },
        id,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!resp.ok) {
      throw new Error(`Odoo JSON-RPC HTTP ${resp.status}`)
    }
    const data = await resp.json()
    if (data.error) {
      const detail = data.error?.data?.message || data.error?.message || JSON.stringify(data.error)
      throw new Error(`Odoo RPC ${service}.${method} 失败: ${detail}`)
    }
    return data.result
  }

  async authenticate(login, password) {
    try {
      const uid = await this.rpc('common', 'authenticate', [this.db, login, password, {}])
      if (typeof uid === 'number' && uid > 0) {
        this.uid = uid
        this.password = password
        return uid
      }
      return false
    } catch {
      return false
    }
  }

  async execute(model, method, args = [], kwargs = {}) {
    if (!this.uid || !this.password) {
      throw new Error('OdooRpcClient 尚未完成认证')
    }
    return this.rpc('object', 'execute_kw', [this.db, this.uid, this.password, model, method, args, kwargs])
  }

  async search(model, domain, kwargs = {}) {
    return this.execute(model, 'search', [domain], kwargs)
  }

  async searchRead(model, domain, fields = [], kwargs = {}) {
    return this.execute(model, 'search_read', [domain], { fields, ...kwargs })
  }

  async create(model, values, kwargs = {}) {
    return this.execute(model, 'create', [values], kwargs)
  }

  async write(model, ids, values, kwargs = {}) {
    return this.execute(model, 'write', [ids, values], kwargs)
  }
}

async function waitForOdooHttp(odooUrl, timeoutMs = 120_000, requireLogin200 = false) {
  const base = odooUrl.replace(/\/+$/, '')
  const target = requireLogin200 ? `${base}/web/login` : `${base}/web/database/selector`
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(target, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      })
      if (requireLogin200) {
        if (resp.status === 200) return
      } else if (resp.status >= 200 && resp.status < 600) {
        return
      }
      lastErr = new Error(`HTTP ${resp.status}`)
    } catch (err) {
      lastErr = err
    }
    await sleep(1500)
  }
  throw new Error(`等待 Odoo (${target}) 就绪超时：${lastErr?.message || '未知错误'}`)
}

async function tryAuthenticateAny(client, login, passwords) {
  for (const pwd of passwords) {
    if (!pwd) continue
    const uid = await client.authenticate(login, pwd)
    if (uid) return { uid, password: pwd }
  }
  return null
}

async function checkRequiredModulesInstalled(client) {
  const required = ['base', 'sale_management', 'account', 'l10n_cn', 'hr_expense']
  try {
    const mods = await client.searchRead(
      'ir.module.module',
      [['name', 'in', required]],
      ['name', 'state'],
    )
    const installed = new Set(mods.filter((m) => m.state === 'installed').map((m) => m.name))
    return required.every((name) => installed.has(name))
  } catch {
    return false
  }
}

function bootstrapOdooModulesInContainer({ containerName, db, pgPassword }) {
  const initArgs = [
    'exec',
    containerName,
    'odoo',
    '--db_host=postgres',
    '--db_port=5432',
    '--db_user=odoo',
    `--db_password=${pgPassword}`,
    '-d',
    db,
    '-i',
    'base,sale_management,account,l10n_cn,hr_expense',
    '--load-language=zh_CN',
    '--without-demo=all',
    '--stop-after-init',
    '--http-port=8079',
    '--gevent-port=8073',
  ]
  const initProc = spawnSync('docker', initArgs, {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 420_000,
  })
  if (initProc.error) {
    throw new Error(`执行 Odoo 模块初始化失败：${initProc.error.message}`)
  }
  if (initProc.status !== 0) {
    throw new Error(
      `Odoo 模块初始化退出码 ${initProc.status}\nSTDOUT:\n${(initProc.stdout || '').slice(-4000)}\nSTDERR:\n${(initProc.stderr || '').slice(-4000)}`,
    )
  }

  const restartProc = spawnSync('docker', ['restart', containerName], {
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (restartProc.error || restartProc.status !== 0) {
    throw new Error(
      `重启 Odoo 容器 ${containerName} 失败：${restartProc.error?.message || restartProc.stderr || restartProc.stdout}`,
    )
  }
}

// 部门 2026 年度差旅费已发生额度（万元）
// 关键不变量：华东 250万/216万=86.40%（突破 85% 红线）、华北 220万/143万=65.0%、华南 180万/108万=60.0%
const DEPT_TRAVEL_USED_WAN = Object.freeze({
  华东事业部: 216.0,
  华北事业部: 143.0,
  华南事业部: 108.0,
  驻场交付与DBA部: 176.4,
  数据库内核部: 102.4,
  工具与生态部: 68.2,
  质量与测试部: 52.2,
  总经办: 62.9,
  财务管理部: 22.8,
  人力行政部: 20.65,
})

// 财务应收与销售订单核心样本（支持跨事业部隔离与调岗权限切换）
const SPOTLIGHT_RECEIVABLES = Object.freeze([
  {
    dept: '华东事业部',
    contractNo: 'HT-2026-HD-001',
    shortName: '苏移',
    partnerName: '江苏省移动通信有限公司',
    productCode: 'VASTDB-MAINT-PLAT',
    description: 'VastDB G100 核心账务库 2026 年度原厂白金级维保及许可尾款（苏移）',
    amount: 1_680_000,
    overdueDays: 78,
    salesEmail: 'linxi@vastdb.cn',
  },
  {
    dept: '华东事业部',
    contractNo: 'HT-2026-HD-002',
    shortName: '浙银',
    partnerName: '浙江民泰商业银行股份有限公司',
    productCode: 'VASTDB-G100-LIC',
    description: 'VastDB G100 核心外围库二期数据库企业许可及终验款（浙银）',
    amount: 925_000,
    overdueDays: 95,
    salesEmail: 'linxi@vastdb.cn',
  },
  {
    dept: '华东事业部',
    contractNo: 'HT-2026-HD-003',
    shortName: '沪数',
    partnerName: '上海市大数据中心',
    productCode: 'VASTDB-G100-LIC',
    description: 'VastDB G100 一网通办政务云底座节点扩容许可费（沪数）',
    amount: 1_150_000,
    overdueDays: 64,
    salesEmail: 'linxi@vastdb.cn',
  },
  {
    dept: '华北事业部',
    contractNo: 'HT-2026-HB-001',
    shortName: '京银',
    partnerName: '北京银行股份有限公司',
    productCode: 'VASTDB-G100-LIC',
    description: 'VastDB G100 信创金融核心替代集群许可及实施款（京银）',
    amount: 1_420_000,
    overdueDays: 52,
    salesEmail: 'chenmo@vastdb.cn',
  },
  {
    dept: '华北事业部',
    contractNo: 'HT-2026-HB-002',
    shortName: '国网信通',
    partnerName: '国家电网信息通信有限公司',
    productCode: 'VASTDB-MAINT-PLAT',
    description: 'VastDB G100 电力调度信息通信集群白金级维保服务（国网信通）',
    amount: 980_000,
    overdueDays: 41,
    salesEmail: 'chenmo@vastdb.cn',
  },
  {
    dept: '华南事业部',
    contractNo: 'HT-2026-HN-001',
    shortName: '粤电',
    partnerName: '广东电网有限责任公司',
    productCode: 'VASTDB-G100-LIC',
    description: 'VastDB G100 计量与调度主站国产化数据库许可款（粤电）',
    amount: 1_260_000,
    overdueDays: 68,
    salesEmail: 'zhanghan@vastdb.cn',
  },
  {
    dept: '华南事业部',
    contractNo: 'HT-2026-HN-002',
    shortName: '粤移',
    partnerName: '中国移动通信集团广东有限公司',
    productCode: 'VASTDB-MAINT-PLAT',
    description: 'VastDB G100 广东移动计费集群年度原厂维保服务（粤移）',
    amount: 840_000,
    overdueDays: 35,
    salesEmail: 'zhanghan@vastdb.cn',
  },
])

const EXTRA_SPOTLIGHT_PARTNERS = Object.freeze([
  { name: '浙江民泰商业银行股份有限公司', shortName: '浙银', city: '杭州', comment: '华东事业部金融大客户，简称：浙银' },
  { name: '上海市大数据中心', shortName: '沪数', city: '上海', comment: '华东事业部政务大客户，简称：沪数' },
  { name: '北京银行股份有限公司', shortName: '京银', city: '北京', comment: '华北事业部金融大客户，简称：京银' },
  { name: '国家电网信息通信有限公司', shortName: '国网信通', city: '北京', comment: '华北事业部能源电力客户，简称：国网信通' },
  { name: '广东电网有限责任公司', shortName: '粤电', city: '广州', comment: '华南事业部能源电力客户，简称：粤电' },
])

async function ensureCompanyAndAccounting(client) {
  // 激活 zh_CN 语言包
  const zhLangs = await client.searchRead(
    'res.lang',
    [['code', '=', 'zh_CN']],
    ['id', 'active'],
    { context: { active_test: false } },
  )
  if (zhLangs.length > 0 && !zhLangs[0].active) {
    await client.write('res.lang', [zhLangs[0].id], { active: true })
  }

  // 管理员使用简体中文
  await client.write('res.users', [client.uid], { lang: 'zh_CN' })

  // 启用 CNY 人民币币种
  const cnyList = await client.searchRead(
    'res.currency',
    [['name', '=', 'CNY']],
    ['id', 'active'],
    { context: { active_test: false } },
  )
  if (cnyList.length === 0) {
    throw new Error('Odoo 中未找到 CNY 币种记录')
  }
  const cnyId = cnyList[0].id
  if (!cnyList[0].active) {
    await client.write('res.currency', [cnyId], { active: true })
  }

  const cnCountries = await client.search('res.country', [['code', '=', 'CN']])
  const cnCountryId = cnCountries[0] || false

  // 更新主公司为「瀚海数据股份有限公司」
  const companies = await client.searchRead('res.company', [['id', '=', 1]], ['id', 'name', 'currency_id', 'country_id'])
  const company = companies[0]
  if (!company) {
    throw new Error('未找到 Odoo 主公司记录 (res.company id=1)')
  }

  const companyUpdates = { name: COMPANY.name }
  if (cnCountryId && (!company.country_id || company.country_id[0] !== cnCountryId)) {
    companyUpdates.country_id = cnCountryId
  }
  await client.write('res.company', [1], companyUpdates)

  // 若尚未存在销售日记账，尝试加载中国会计科目表 (l10n_cn)
  let saleJournals = await client.searchRead(
    'account.journal',
    [
      ['type', '=', 'sale'],
      ['company_id', '=', 1],
    ],
    ['id', 'name', 'code', 'default_account_id'],
  )

  if (saleJournals.length === 0) {
    try {
      await client.execute('account.chart.template', 'try_loading', ['cn', 1], { install_demo: false })
    } catch {
      try {
        await client.execute('account.chart.template', 'try_loading', ['generic_coa', 1], { install_demo: false })
      } catch {
        // 兜底创建基础科目与销售日记账
      }
    }
    saleJournals = await client.searchRead(
      'account.journal',
      [
        ['type', '=', 'sale'],
        ['company_id', '=', 1],
      ],
      ['id', 'name', 'code', 'default_account_id'],
    )
  }

  // 在未产生过账分录前确保币种为 CNY
  const freshCompany = (await client.searchRead('res.company', [['id', '=', 1]], ['currency_id']))[0]
  if (!freshCompany?.currency_id || freshCompany.currency_id[0] !== cnyId) {
    try {
      await client.write('res.company', [1], { currency_id: cnyId })
    } catch {
      // 若已有历史日记账分录则保留现有币种配置
    }
  }

  // 查找收入科目与费用科目，兜底保障过账不缺科目
  let incomeAccounts = await client.searchRead(
    'account.account',
    [
      ['company_id', '=', 1],
      ['account_type', '=', 'income'],
    ],
    ['id', 'code', 'name'],
    { limit: 1 },
  )
  if (incomeAccounts.length === 0) {
    const accId = await client.create('account.account', {
      code: '600101',
      name: '主营业务收入-数据库许可与服务',
      account_type: 'income',
      company_id: 1,
    })
    incomeAccounts = [{ id: accId, code: '600101', name: '主营业务收入-数据库许可与服务' }]
  }

  let expenseAccounts = await client.searchRead(
    'account.account',
    [
      ['company_id', '=', 1],
      ['account_type', '=', 'expense'],
    ],
    ['id', 'code', 'name'],
    { limit: 1 },
  )
  if (expenseAccounts.length === 0) {
    const accId = await client.create('account.account', {
      code: '660101',
      name: '销售及差旅费用',
      account_type: 'expense',
      company_id: 1,
    })
    expenseAccounts = [{ id: accId, code: '660101', name: '销售及差旅费用' }]
  }

  if (saleJournals.length === 0) {
    const jId = await client.create('account.journal', {
      name: '客户销售发票日记账',
      code: 'INV',
      type: 'sale',
      company_id: 1,
      default_account_id: incomeAccounts[0].id,
    })
    saleJournals = [{ id: jId, name: '客户销售发票日记账', code: 'INV', default_account_id: [incomeAccounts[0].id] }]
  }

  return {
    companyId: 1,
    companyName: COMPANY.name,
    cnyId,
    cnCountryId,
    saleJournalId: saleJournals[0].id,
    incomeAccountId: incomeAccounts[0].id,
    expenseAccountId: expenseAccounts[0].id,
  }
}

async function ensureDepartments(client) {
  const deptIdByName = {}
  for (const dept of DEPARTMENTS) {
    const existing = await client.search('hr.department', [
      ['name', '=', dept.name],
      ['company_id', '=', 1],
    ])
    let id = existing[0]
    if (!id) {
      id = await client.create('hr.department', {
        name: dept.name,
        company_id: 1,
      })
    }
    deptIdByName[dept.name] = id
  }
  return deptIdByName
}

async function ensureAnalyticBudgets(client) {
  const planName = '部门费控预算计划'
  let planIds = await client.search('account.analytic.plan', [['name', '=', planName]])
  let planId = planIds[0]
  if (!planId) {
    planId = await client.create('account.analytic.plan', {
      name: planName,
      description: '瀚海数据股份有限公司 2026 年度各部门差旅与费控预算分析计划',
    })
  }

  const analyticByDept = {}
  for (const dept of DEPARTMENTS) {
    const code = `${dept.code}_TRAVEL`
    const accountName = `${dept.name} - 差旅费预算`
    let accIds = await client.search('account.analytic.account', [['code', '=', code]])
    if (accIds.length === 0) {
      accIds = await client.search('account.analytic.account', [['name', '=', accountName]])
    }
    let accId = accIds[0]
    if (!accId) {
      accId = await client.create('account.analytic.account', {
        name: accountName,
        code,
        plan_id: planId,
        company_id: 1,
      })
    } else {
      await client.write('account.analytic.account', [accId], {
        name: accountName,
        code,
        plan_id: planId,
      })
    }

    const budgetYuan = Math.round(dept.travelBudgetWan * 10_000)
    const usedWan = DEPT_TRAVEL_USED_WAN[dept.name] ?? Number((dept.travelBudgetWan * 0.6).toFixed(2))
    const spentYuan = Math.round(usedWan * 10_000)

    const budgetLineName = `[预算额度] 2026年度${dept.name}差旅费预算`
    const spentLineName = `[已发生费用] 2026年1-12月${dept.name}差旅费累计支出`

    const upsertLine = async (name, amount, date) => {
      const lines = await client.searchRead(
        'account.analytic.line',
        [
          ['account_id', '=', accId],
          ['name', '=', name],
        ],
        ['id', 'amount'],
      )
      if (lines.length === 0) {
        await client.create('account.analytic.line', {
          name,
          account_id: accId,
          amount,
          date,
          company_id: 1,
        })
      } else if (Math.abs(Number(lines[0].amount) - amount) > 0.01) {
        await client.write('account.analytic.line', [lines[0].id], { amount, date })
      }
    }

    await upsertLine(budgetLineName, budgetYuan, '2026-01-01')
    await upsertLine(spentLineName, -spentYuan, '2026-12-15')

    analyticByDept[dept.name] = {
      id: accId,
      code,
      name: accountName,
      budgetYuan,
      spentYuan,
      usagePct: Number(((spentYuan / budgetYuan) * 100).toFixed(2)),
    }
  }
  return { planId, analyticByDept }
}

async function ensureUsersAndEmployees(client, deptIdByName) {
  // 全部 10 位核心角色 + 14 位各部门代表员工（覆盖 10 个部门）
  const extraReps = EMPLOYEES.slice(SPOTLIGHT_EMPLOYEES.length, SPOTLIGHT_EMPLOYEES.length + 14)
  const targetEmployees = [...SPOTLIGHT_EMPLOYEES, ...extraReps]

  const userByEmail = {}
  const employeeByEmail = {}

  for (const emp of targetEmployees) {
    const isResigned = emp.username === 'zhaogang' || emp.status === 'resigned'
    const deptId = emp.department ? deptIdByName[emp.department] || false : false
    const empPassword = emp.isAdmin ? COMPANY.adminPassword : COMPANY.staffPassword

    // 1. 查找或创建 res.users（带 active_test: false 防止已停用的赵刚重复创建）
    const existingUsers = await client.searchRead(
      'res.users',
      ['|', ['login', '=', emp.email], ['login', '=', emp.username]],
      ['id', 'login', 'active'],
      { context: { active_test: false } },
    )

    let userId = existingUsers[0]?.id
    if (!userId) {
      userId = await client.create(
        'res.users',
        {
          name: emp.fullName,
          login: emp.email,
          email: emp.email,
          password: empPassword,
          lang: 'zh_CN',
          company_id: 1,
          company_ids: [[6, 0, [1]]],
          active: true,
        },
        { context: { no_reset_password: true } },
      )
    } else {
      // 同步基本信息；对在职用户确保 active=true
      await client.write(
        'res.users',
        [userId],
        {
          name: emp.fullName,
          email: emp.email,
          lang: 'zh_CN',
          ...(isResigned ? {} : { active: true }),
        },
        { context: { active_test: false } },
      )
    }

    // 2. 查找或创建关联的 hr.employee
    const existingEmps = await client.searchRead(
      'hr.employee',
      ['|', ['work_email', '=', emp.email], ['user_id', '=', userId]],
      ['id', 'active'],
      { context: { active_test: false } },
    )

    const empVals = {
      name: emp.fullName,
      work_email: emp.email,
      work_phone: emp.phone,
      job_title: emp.title,
      department_id: deptId,
      company_id: 1,
      user_id: userId,
      barcode: emp.workcode,
      active: !isResigned,
    }

    let empId = existingEmps[0]?.id
    if (!empId) {
      // 离职用户先以 active: true 关联，随后统一置为停用
      empId = await client.create('hr.employee', { ...empVals, active: true })
    } else {
      await client.write('hr.employee', [empId], empVals, { context: { active_test: false } })
    }

    // 3. 对离职员工（特别是 zhaogang）强制停用 res.users.active = false 与 hr.employee.active = false
    if (isResigned) {
      await client.write('hr.employee', [empId], { active: false }, { context: { active_test: false } })
      await client.write('res.users', [userId], { active: false }, { context: { active_test: false } })
    }

    userByEmail[emp.email] = {
      id: userId,
      login: emp.email,
      username: emp.username,
      name: emp.fullName,
      active: !isResigned,
      department: emp.department || '',
    }
    employeeByEmail[emp.email] = {
      id: empId,
      userId,
      workcode: emp.workcode,
      name: emp.fullName,
      department: emp.department || '',
      active: !isResigned,
    }
  }

  return { userByEmail, employeeByEmail }
}

async function ensureProducts(client, { incomeAccountId, expenseAccountId }) {
  const specs = [
    {
      code: 'VASTDB-G100-LIC',
      name: 'VastDB G100 企业版数据库许可',
      detailed_type: 'service',
      sale_ok: true,
      purchase_ok: false,
      can_be_expensed: false,
      list_price: 280_000,
      standard_price: 0,
      property_account_income_id: incomeAccountId,
    },
    {
      code: 'VASTDB-MAINT-PLAT',
      name: 'VastDB 原厂白金级年度维保服务',
      detailed_type: 'service',
      sale_ok: true,
      purchase_ok: false,
      can_be_expensed: false,
      list_price: 180_000,
      standard_price: 0,
      property_account_income_id: incomeAccountId,
    },
    {
      code: 'EXP-HOTEL',
      name: '差旅住宿费',
      detailed_type: 'service',
      sale_ok: false,
      purchase_ok: true,
      can_be_expensed: true,
      list_price: 550,
      standard_price: 550,
      property_account_expense_id: expenseAccountId,
    },
    {
      code: 'EXP-TRAFFIC',
      name: '城际差旅交通费',
      detailed_type: 'service',
      sale_ok: false,
      purchase_ok: true,
      can_be_expensed: true,
      list_price: 680,
      standard_price: 680,
      property_account_expense_id: expenseAccountId,
    },
  ]

  const productByCode = {}
  for (const spec of specs) {
    const existing = await client.search('product.product', [['default_code', '=', spec.code]])
    const vals = {
      name: spec.name,
      default_code: spec.code,
      detailed_type: spec.detailed_type,
      sale_ok: spec.sale_ok,
      purchase_ok: spec.purchase_ok,
      can_be_expensed: spec.can_be_expensed,
      list_price: spec.list_price,
      standard_price: spec.standard_price,
      taxes_id: [[6, 0, []]],
      ...(spec.property_account_income_id ? { property_account_income_id: spec.property_account_income_id } : {}),
      ...(spec.property_account_expense_id ? { property_account_expense_id: spec.property_account_expense_id } : {}),
    }
    let id = existing[0]
    if (!id) {
      id = await client.create('product.product', vals)
    } else {
      await client.write('product.product', [id], vals)
    }
    productByCode[spec.code] = id
  }
  return productByCode
}

async function ensureCustomers(client, cnCountryId) {
  const partnerByShortName = {}
  const partnerByName = {}

  const upsertPartner = async ({ name, shortName, city, phone, comment }) => {
    let existing = await client.search('res.partner', [
      ['is_company', '=', true],
      ['name', '=', name],
    ])
    if (existing.length === 0 && shortName) {
      existing = await client.search('res.partner', [
        ['is_company', '=', true],
        ['ref', '=', shortName],
      ])
    }
    const vals = {
      name,
      is_company: true,
      ref: shortName,
      city: city || '',
      phone: phone || false,
      country_id: cnCountryId || false,
      customer_rank: 1,
      comment: comment || '',
    }
    let id = existing[0]
    if (!id) {
      id = await client.create('res.partner', vals)
    } else {
      await client.write('res.partner', [id], vals)
    }
    if (shortName) partnerByShortName[shortName] = id
    partnerByName[name] = id
    return id
  }

  for (const cust of CUSTOMERS) {
    // 针对苏移统一使用「江苏省移动通信有限公司」为主抬头并在备注保留集团全称与简称别名
    const isSuyi = cust.shortName === '苏移'
    const legalTitle = isSuyi ? '江苏省移动通信有限公司' : cust.legalName
    const comment = isSuyi
      ? `集团全称：${cust.legalName} | 常用简称：${cust.aliases.join(' / ')} | 区域：${cust.regionDept} | SLA：${cust.slaTier}`
      : `常用简称：${cust.aliases.join(' / ')} | 区域：${cust.regionDept} | 行业：${cust.industry} | SLA：${cust.slaTier}`
    await upsertPartner({
      name: legalTitle,
      shortName: cust.shortName,
      city: cust.city,
      phone: cust.contactPhone,
      comment,
    })
  }

  for (const extra of EXTRA_SPOTLIGHT_PARTNERS) {
    await upsertPartner({
      name: extra.name,
      shortName: extra.shortName,
      city: extra.city,
      comment: extra.comment,
    })
  }

  return { partnerByShortName, partnerByName }
}

async function ensureSalesAndInvoices(
  client,
  { partnerByShortName, partnerByName, productByCode, userByEmail, saleJournalId, incomeAccountId },
) {
  const salesOrders = []
  const invoices = []

  for (const item of SPOTLIGHT_RECEIVABLES) {
    const tagRef = `[${item.dept}] ${item.contractNo} | ${item.shortName}`
    const partnerId = partnerByName[item.partnerName] || partnerByShortName[item.shortName]
    if (!partnerId) {
      throw new Error(`未找到客户档案：${item.partnerName} (${item.shortName})`)
    }
    const productId = productByCode[item.productCode]
    const salesUserId = userByEmail[item.salesEmail]?.id || client.uid

    // 1. 销售订单 (sale.order)
    const existingOrders = await client.searchRead(
      'sale.order',
      [['client_order_ref', '=', tagRef]],
      ['id', 'name', 'state', 'amount_total'],
    )
    let orderId = existingOrders[0]?.id
    let orderState = existingOrders[0]?.state
    if (!orderId) {
      orderId = await client.create('sale.order', {
        partner_id: partnerId,
        client_order_ref: tagRef,
        origin: item.contractNo,
        user_id: salesUserId,
        company_id: 1,
        order_line: [
          [
            0,
            0,
            {
              product_id: productId,
              name: item.description,
              product_uom_qty: 1,
              price_unit: item.amount,
              tax_id: [[6, 0, []]],
            },
          ],
        ],
      })
      orderState = 'draft'
    }
    if (orderState === 'draft' || orderState === 'sent') {
      await client.execute('sale.order', 'action_confirm', [[orderId]])
    }
    const [orderRec] = await client.searchRead('sale.order', [['id', '=', orderId]], ['id', 'name', 'state', 'amount_total', 'client_order_ref'])
    salesOrders.push(orderRec)

    // 2. 已过账逾期应收发票 (account.move, move_type='out_invoice')
    const existingMoves = await client.searchRead(
      'account.move',
      [
        ['move_type', '=', 'out_invoice'],
        ['ref', '=', tagRef],
      ],
      ['id', 'name', 'state', 'payment_state', 'amount_total', 'amount_residual', 'invoice_date_due'],
    )
    let moveId = existingMoves[0]?.id
    let moveState = existingMoves[0]?.state

    if (!moveId) {
      const invoiceDate = isoDateDaysAgo(item.overdueDays + 30)
      const dueDate = isoDateDaysAgo(item.overdueDays)
      moveId = await client.create('account.move', {
        move_type: 'out_invoice',
        partner_id: partnerId,
        ref: tagRef,
        invoice_origin: item.contractNo,
        invoice_date: invoiceDate,
        invoice_date_due: dueDate,
        invoice_user_id: salesUserId,
        journal_id: saleJournalId,
        company_id: 1,
        invoice_line_ids: [
          [
            0,
            0,
            {
              product_id: productId,
              name: item.description,
              quantity: 1,
              price_unit: item.amount,
              account_id: incomeAccountId,
              tax_ids: [[6, 0, []]],
            },
          ],
        ],
      })
      moveState = 'draft'
    }

    if (moveState === 'draft') {
      await client.execute('account.move', 'action_post', [[moveId]])
    }

    const [moveRec] = await client.searchRead(
      'account.move',
      [['id', '=', moveId]],
      ['id', 'name', 'ref', 'state', 'payment_state', 'amount_total', 'amount_residual', 'invoice_date', 'invoice_date_due'],
    )
    invoices.push(moveRec)
  }

  return { salesOrders, invoices }
}

async function ensureHistoricalExpenses(client, { employeeByEmail, productByCode, analyticByDept }) {
  const fieldsMeta = await client.execute('hr.expense', 'fields_get', [], { attributes: ['type', 'readonly'] })
  const hasTotalAmountCurrency = Boolean(fieldsMeta.total_amount_currency)
  const hasAnalyticDistribution = Boolean(fieldsMeta.analytic_distribution)

  const expenseItems = [
    {
      name: '[BX-2026-HD-011] 周明-南京苏移现场驻场住宿费(6晚)',
      email: 'zhouming@vastdb.cn',
      dept: '华东事业部',
      productCode: 'EXP-HOTEL',
      amount: 3300,
      date: isoDateDaysAgo(22),
      description: '华东事业部苏移核心账务库割接现场驻场保障住宿费（南京，关联出差单 LC-CC-20261203-018 前期驻场）',
    },
    {
      name: '[BX-2026-HD-012] 林溪-杭州浙银客户回款拜访高铁交通费',
      email: 'linxi@vastdb.cn',
      dept: '华东事业部',
      productCode: 'EXP-TRAFFIC',
      amount: 486,
      date: isoDateDaysAgo(14),
      description: '上海虹桥往返杭州东高铁票及市内交通费（浙银核心外围库二期回款推进）',
    },
    {
      name: '[BX-2026-HB-007] 陈默-天津港政务云项目方案宣讲差旅住宿费',
      email: 'chenmo@vastdb.cn',
      dept: '华北事业部',
      productCode: 'EXP-HOTEL',
      amount: 1120,
      date: isoDateDaysAgo(18),
      description: '华北事业部天津港信创替换方案评审差旅住宿费（2晚）',
    },
    {
      name: '[BX-2026-KN-004] 武建明-南京苏移P0故障紧急驰援机票与高铁费',
      email: 'wujian@vastdb.cn',
      dept: '数据库内核部',
      productCode: 'EXP-TRAFFIC',
      amount: 1680,
      date: isoDateDaysAgo(9),
      description: '数据库内核部主程赴南京现场排查苏移向量索引并发崩溃 P0 缺陷交通费',
    },
    {
      name: '[BX-2026-FN-003] 苏晴-上海华东大区年度经营审计差旅住宿费',
      email: 'suqing@vastdb.cn',
      dept: '财务管理部',
      productCode: 'EXP-HOTEL',
      amount: 1650,
      date: isoDateDaysAgo(16),
      description: '财务管理部赴上海华东事业部开展 Q4 收入确认与费控巡检住宿费（3晚）',
    },
    {
      name: '[BX-2026-HR-002] 王敏-南京交付中心校招与绩效面谈交通费',
      email: 'wangmin@vastdb.cn',
      dept: '人力行政部',
      productCode: 'EXP-TRAFFIC',
      amount: 920,
      date: isoDateDaysAgo(25),
      description: '人力行政部赴南京驻场交付中心开展核心 DBA 绩效校准往返高铁费',
    },
  ]

  const expenses = []
  for (const item of expenseItems) {
    const emp = employeeByEmail[item.email]
    if (!emp) continue
    const existing = await client.searchRead('hr.expense', [['name', '=', item.name]], ['id', 'name', 'state'])
    if (existing.length > 0) {
      expenses.push(existing[0])
      continue
    }

    const analyticId = analyticByDept[item.dept]?.id
    const vals = {
      name: item.name,
      employee_id: emp.id,
      product_id: productByCode[item.productCode],
      quantity: 1,
      date: item.date,
      payment_mode: 'own_account',
      description: item.description,
      company_id: 1,
      ...(hasTotalAmountCurrency
        ? { total_amount_currency: item.amount }
        : { unit_amount: item.amount }),
      ...(hasAnalyticDistribution && analyticId ? { analytic_distribution: { [String(analyticId)]: 100 } } : {}),
    }
    const id = await client.create('hr.expense', vals)
    expenses.push({ id, name: item.name, state: 'draft', amount: item.amount })
  }

  return expenses
}

export async function seedOdooErp(options = {}) {
  const odooUrl = (
    options.odooUrl ||
    process.env.VAST_ODOO_URL ||
    `http://127.0.0.1:${process.env.VAST_ODOO_PORT || 18069}`
  ).replace(/\/+$/, '')
  const db = options.db || process.env.VAST_ODOO_DB || 'vast_odoo'
  const adminLogin = options.adminLogin || process.env.VAST_ODOO_ADMIN_LOGIN || 'admin'
  const targetAdminPassword = options.adminPassword || process.env.VAST_ODOO_ADMIN_PASSWORD || 'VastOdoo@2026!'
  const containerName = options.containerName || process.env.VAST_ODOO_CONTAINER || 'dsh-poc-vastdb-odoo'
  const pgPassword = options.pgPassword || process.env.VAST_PG_PASSWORD || 'vastdb_poc_pg'

  await waitForOdooHttp(odooUrl, Number(options.waitTimeoutMs || 120_000), false)

  const client = new OdooRpcClient({ odooUrl, db })
  const candidatePasswords = [targetAdminPassword, 'admin', COMPANY.adminPassword]

  // Step A: 检查 vast_odoo 是否已安装所需企业模块
  let auth = await tryAuthenticateAny(client, adminLogin, candidatePasswords)
  const alreadyInitialized = auth ? await checkRequiredModulesInstalled(client) : false

  if (!alreadyInitialized) {
    bootstrapOdooModulesInContainer({ containerName, db, pgPassword })
    await waitForOdooHttp(odooUrl, 120_000, true)
    auth = await tryAuthenticateAny(client, adminLogin, candidatePasswords)
  }

  if (!auth) {
    throw new Error(`无法通过 JSON-RPC 登录 Odoo (${odooUrl}, db=${db}, login=${adminLogin})`)
  }

  // Step B: 幂等统一管理员密码为 targetAdminPassword
  if (auth.password !== targetAdminPassword) {
    await client.write('res.users', [auth.uid], { password: targetAdminPassword, lang: 'zh_CN' })
    const reAuth = await client.authenticate(adminLogin, targetAdminPassword)
    if (!reAuth) {
      throw new Error('更新 Odoo 管理员密码后重新认证失败')
    }
  }

  // Step B2: 为管理员开启分析会计、财务核算、费用与销售管理权限组（Odoo 17 默认未开启分析会计组）
  const requiredGroups = [
    ['analytic', 'group_analytic_accounting'],
    ['account', 'group_account_readonly'],
    ['account', 'group_account_user'],
    ['account', 'group_account_invoice'],
    ['account', 'group_account_manager'],
    ['hr_expense', 'group_hr_expense_manager'],
    ['sales_team', 'group_sale_manager'],
  ]
  const groupCmds = []
  for (const [mod, name] of requiredGroups) {
    const rows = await client.searchRead(
      'ir.model.data',
      [
        ['module', '=', mod],
        ['name', '=', name],
        ['model', '=', 'res.groups'],
      ],
      ['res_id'],
    )
    if (rows[0]?.res_id) {
      groupCmds.push([4, rows[0].res_id])
    }
  }
  if (groupCmds.length > 0) {
    await client.write('res.users', [client.uid], { groups_id: groupCmds })
  }

  // Step C: 幂等灌入主数据与财务业务单据
  const accounting = await ensureCompanyAndAccounting(client)
  const deptIdByName = await ensureDepartments(client)
  const { planId, analyticByDept } = await ensureAnalyticBudgets(client)
  const { userByEmail, employeeByEmail } = await ensureUsersAndEmployees(client, deptIdByName)
  const productByCode = await ensureProducts(client, accounting)
  const { partnerByShortName, partnerByName } = await ensureCustomers(client, accounting.cnCountryId)
  const { salesOrders, invoices } = await ensureSalesAndInvoices(client, {
    partnerByShortName,
    partnerByName,
    productByCode,
    userByEmail,
    saleJournalId: accounting.saleJournalId,
    incomeAccountId: accounting.incomeAccountId,
  })
  const expenses = await ensureHistoricalExpenses(client, {
    employeeByEmail,
    productByCode,
    analyticByDept,
  })

  return {
    ok: true,
    service: 'odoo-erp',
    odooUrl,
    db,
    adminLogin,
    adminPassword: targetAdminPassword,
    company: accounting.companyName,
    analyticPlanId: planId,
    departments: deptIdByName,
    analyticAccounts: analyticByDept,
    users: userByEmail,
    customerCount: Object.keys(partnerByName).length,
    salesOrders,
    invoices,
    expenses,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  seedOdooErp()
    .then((res) => {
      console.log(
        JSON.stringify(
          {
            ok: res.ok,
            odooUrl: res.odooUrl,
            db: res.db,
            adminLogin: res.adminLogin,
            company: res.company,
            departmentCount: Object.keys(res.departments).length,
            eastTravelBudget: res.analyticAccounts['华东事业部'],
            userCount: Object.keys(res.users).length,
            customerCount: res.customerCount,
            salesOrderCount: res.salesOrders.length,
            invoiceCount: res.invoices.length,
            expenseCount: res.expenses.length,
          },
          null,
          2,
        ),
      )
    })
    .catch((err) => {
      console.error('[seed-odoo-erp] FAILED:', err.message)
      process.exit(1)
    })
}
