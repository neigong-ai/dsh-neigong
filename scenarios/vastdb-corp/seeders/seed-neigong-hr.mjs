#!/usr/bin/env node
/**
 * 瀚海数据股份有限公司（VastDB Tech）NeiGong-HR 幂等数据初始化脚本。
 *
 * 功能：
 * 1. 初始化 NeiGong-HR 核心与业务表结构（ensureHrSchema），并补充 hr_biz.attendance_daily 与 hr_biz.leave_balances。
 * 2. 导入 10 个正式部门（+ 待定岗 DEPT_UNASSIGNED 供无部门管培生吴新外键关联）与全部 64 名员工花名册
 *    （含已离职赵刚 VD0177 status='离职' 触发秒级熔断、试用期员工与外包驻场 DBA）。
 * 3. 精确配置 NeiGong-HR 实名保权角色映射（public.ng_users + public.ng_project_members）：
 *    - 王敏（wangmin, VD0019, isHrAdmin=true）：is_admin=TRUE + project_admin -> 通过内功台 ee_jwt 解锁全部 19 个 HR 管理工具与全部知识库；
 *    - 周明（zhouming, VD0215）等其余 63 名员工：is_admin=FALSE + viewer -> 通过内功台 ee_jwt 仅解锁 11 个员工自助工具（Zero-IDOR，禁止越权查阅他人薪酬或花名册）；
 *    - 赵刚（zhaogang, VD0177）：hr_biz.employees.status='离职' 且 ng_users.is_active=FALSE -> 实名通道秒级拦截。
 * 4. 写入 2026-10/11/12 月度考勤、周明 2026-12-03 至 2026-12-14 连续 12 天南京出差/驻场明细、
 *    全员年假/调休余额、2026-10/11/12 已发放电子工资单（含周明南京驻场津贴）、绩效周期与考评记录。
 * 5. 写入 4 份全员可读 HR 核心制度文档（入离调转、薪酬福利与绩效、考勤与出差补贴、员工保密与信息安全）
 *    及 1 份仅限 HR 内部查阅的内控 SOP（验证 HR 内部知识库隔离），并建立双隔离 MCP 发布组。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, sha256Hex } from '../shared/pg.mjs';
import { COMPANY, DEPARTMENTS, EMPLOYEES } from '../shared/roster.mjs';
import { hashPassword, parseDocument } from '../../../neigong-data/src/index.js';
import { ensureHrSchema } from '../../../neigong-hr/src/core/hr-schema.js';
import { computeMonthlyPayrollRow } from '../../../neigong-hr/src/core/payslip-pdf.js';
import { HR_STORAGE_DIR } from '../../../neigong-hr/src/server/host.js';

export const VAST_HR_PROJECT_ID = 'proj_hr_main';
export const VAST_HR_DATASOURCE_ID = 'ds_hr_core_pg';
export const VAST_HR_ADMIN_API_KEY = 'ngk_vast_hr_admin_2026';
export const VAST_HR_EMPLOYEE_API_KEY = 'ngk_vast_hr_employee_2026';

const DEFAULT_DATABASE_URL =
  process.env.VAST_HR_DATABASE_URL ||
  process.env.NEIGONG_HR_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@127.0.0.1:5432/vast_hr';

const DEFAULT_BASE_URL =
  process.env.VAST_HR_URL ||
  process.env.NEIGONG_HR_URL ||
  'http://127.0.0.1:8095';

const DEPT_LEADERS = Object.freeze({
  DEPT_EXEC: '张瀚',
  DEPT_KERNEL: '武建明',
  DEPT_ECO: '林曦',
  DEPT_QA: '张瀚',
  DEPT_EAST: '林溪',
  DEPT_NORTH: '陈默',
  DEPT_SOUTH: '张瀚',
  DEPT_DBA: '周明',
  DEPT_FIN: '苏晴',
  DEPT_HR: '王敏',
  DEPT_UNASSIGNED: '王敏',
});

const DEPT_COST_CENTERS = Object.freeze({
  DEPT_EXEC: 'CC-VD01',
  DEPT_KERNEL: 'CC-VD02',
  DEPT_ECO: 'CC-VD03',
  DEPT_QA: 'CC-VD04',
  DEPT_EAST: 'CC-VD05',
  DEPT_NORTH: 'CC-VD06',
  DEPT_SOUTH: 'CC-VD07',
  DEPT_DBA: 'CC-VD08',
  DEPT_FIN: 'CC-VD09',
  DEPT_HR: 'CC-VD10',
  DEPT_UNASSIGNED: 'CC-VD99',
});

const DEPT_NAME_TO_CODE = new Map(DEPARTMENTS.map((d) => [d.name, d.code]));

function mapDeptCode(deptName) {
  const name = String(deptName || '').trim();
  if (!name) return 'DEPT_UNASSIGNED';
  return DEPT_NAME_TO_CODE.get(name) || 'DEPT_UNASSIGNED';
}

function mapHrStatus(status) {
  if (status === 'resigned') return '离职';
  if (status === 'probation') return '试用期';
  return '在职';
}

function mapEmploymentType(emp) {
  if (emp.isContractor) return '外包';
  if (emp.username === 'wuxin' || /实习/.test(emp.title || '')) return '实习';
  return '正式';
}

function derivePerfRating(emp, idx) {
  const fixed = {
    zhanghan: 'S',
    linxi: 'S',
    wujian: 'S',
    wangmin: 'S',
    zhouming: 'A',
    suqing: 'A',
    chenmo: 'B+',
    linxi02: 'B+',
    wuxin: 'B+',
    zhaogang: 'B',
  };
  if (fixed[emp.username]) return fixed[emp.username];
  const ratings = ['A', 'B+', 'B+', 'A', 'B+', 'B', 'S', 'B+', 'A', 'B+'];
  return ratings[idx % ratings.length];
}

function addYearsIso(isoDate, years) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '2028-12-31';
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

function addMonthsIso(isoDate, months) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '2027-03-31';
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

const HR_KNOWLEDGE_BASES = [
  {
    id: 'kb_hr_lifecycle',
    name: '入离调转与信息安全手册',
    category: '入离调转与保密',
    audience: 'all_employees',
    sort_order: 10,
    description: '面向全员：涵盖新员工入职、试用期转正、内部调岗、离职交接流程以及员工保密与信息安全红线规范。',
  },
  {
    id: 'kb_hr_compensation',
    name: '薪酬福利与绩效制度',
    category: '薪酬与绩效',
    audience: 'all_employees',
    sort_order: 20,
    description: '面向全员：P4–P8 / M1–M5 双通道职级体系、发薪日、五险一金比例、季度与年度绩效考核及年终奖系数规则。',
  },
  {
    id: 'kb_hr_attendance',
    name: '考勤休假与出差补贴规定',
    category: '考勤与出差',
    audience: 'all_employees',
    sort_order: 30,
    description: '面向全员：企业微信弹性打卡规则、法定与司龄年假、病假调休、以及原厂驻场出差补贴标准。',
  },
  {
    id: 'kb_hr_internal_sop',
    name: 'HR 敏感数据与离职熔断内控指引',
    category: 'HR内部指引',
    audience: 'hr_only',
    sort_order: 40,
    description: '仅限 HRBP 与人力管理员查阅（普通员工自助通道与 MCP 自动隔离）：薪酬保密分级、劳动合规风控与离职权限秒级回收 SOP。',
  },
];

const HR_POLICY_DOCS = [
  {
    id: 'doc_vast_hr_lifecycle_2026',
    kb_id: 'kb_hr_lifecycle',
    filename: '瀚海数据入离调转管理办法-2026.md',
    content: `# 瀚海数据股份有限公司入离调转管理办法（2026 版）

## 第一章 入职报到与账号开通
1. 新员工报到当日须提交身份证原件、学历学位证、近三个月二级以上医院体检报告及上一单位离职证明原件。
2. 报到前一个工作日由人力行政部触发身份同步，自动开通企业微信、统一单点登录（SSO）、企业邮箱（\`username@vastdb.cn\`）与内功台访问权限；研发及驻场交付岗位同步按需开通 TAPD 与 VastDB 内部知识库权限。
3. 尚未确定最终部门归属的研发管培实习生（如待定岗阶段）统一暂挂“待定岗”序列，仅开放基础办公与制度查询权限，严禁访问任何大区经营数据（RLS 缺省执行 Fail-Closed 拦截）。

## 第二章 试用期管理与转正考核
1. 三年期劳动合同标准试用期为 6 个月（优秀社招及 P7 以上技术骨干经审批可设 3 个月）。
2. 试用期满前 30 天由 HRBP（人力行政部王敏团队）向直属主管发起转正提醒；满前 15 天员工提交转正述职报告；满前 5 天经 NeiGong-HR 变更审批台由 HRBP 人工核准后正式转正。
3. 试用期阶段绩效达 A 及以上者，可由直属主管提名并经部门负责人与人力行政部双签提前转正。

## 第三章 内部活水与跨部门调岗
1. 正式员工在当前岗位连续满 12 个月且最近一次绩效 B+ 及以上，可申请公司内部活水调岗（如华北事业部与华东事业部大区间轮岗）。
2. 调岗审批通过并生效后，NeiGong-HR 主库将实时更新员工归属部门，并向内功台统一身份目录推送部门变更事件，确保下一刻起大区行级安全（RLS）权限自动切换至新事业部，杜绝原大区数据权限残留。

## 第四章 离职办理与权限秒级回收
1. 正式员工主动离职须提前 30 天书面提出申请，试用期员工提前 3 天通知；离职当日须完成客户资料交接、测试设备归还与保密承诺回执签署。
2. HRBP 在 NeiGong-HR 批准离职生效后，系统自动将员工状态置为“离职”，实时触发 HR/OA/Data/内功台全链路账号停用与权限熔断，即使外围遗留系统（如 TAPD）尚未手工销号，统一网关仍将在入口层彻底阻断调用。
`,
  },
  {
    id: 'doc_vast_hr_comp_perf_2026',
    kb_id: 'kb_hr_compensation',
    filename: '瀚海数据薪酬福利与绩效制度-2026.md',
    content: `# 瀚海数据股份有限公司薪酬福利与绩效制度（2026 版）

## 第一章 职级双通道与薪酬发放
1. 公司建立专业技术序列（P4–P8）与管理序列（M1–M5）双通道发展体系，每年 4 月与 10 月开放晋升评审窗口。
2. 固定月薪于每月 10 日发放上月自然月工资（遇周末或法定节假日提前至前一工作日发放）。
3. 五险一金按员工实际月薪足额缴纳（按当地社平上限封顶），住房公积金单位与个人缴纳比例均为 12%；每月 15 日（含）前入职当月即缴纳，全员额外享有年度商业补充医疗保险与深度体检。

## 第二章 绩效考核周期与强制校准分布
1. 公司实行半年度绩效考核（H1 / H2），绩效等级分为 S、A、B+、B、C 五档，参考分布比例为 S（10%）、A（25%）、B+（45%）、B（15%）、C（5%）。
2. 员工自评 -> 直属主管初评 -> 部门负责人与 HRBP 校准 -> 人力行政部发布归档。个人绩效与个人电子工资单受严格零越权（Zero-IDOR）保护，普通员工仅可通过本人实名身份查询本人记录。

## 第三章 年终绩效奖金与专项激励
1. 年度绩效奖金基准为 2–4 个月月薪，按绩效系数核算：S 档系数 1.6–2.0；A 档系数 1.2–1.4；B+ 档系数 1.0；B 档系数 0.6–0.8；C 档不发放年终奖并启动绩效改进计划（PIP）。
2. VastDB G100 核心攻关（如 P0 级政企客户应急修复、重大金融/运营商核心库上线验收）由高级副总裁与技术委员会联合评审发放项目专项奖金。
`,
  },
  {
    id: 'doc_vast_hr_attendance_travel_2026',
    kb_id: 'kb_hr_attendance',
    filename: '瀚海数据考勤与出差补贴规定-2026.md',
    content: `# 瀚海数据股份有限公司考勤与出差补贴规定（2026 版）

## 第一章 企微考勤与弹性工时
1. 公司统一以企业微信打卡及审批台账作为月度考勤结算依据，标准工时为周一至周五每日有效工作 8 小时（不含午休 1.5 小时）。
2. 总部及研发中心实行 09:00–10:00 弹性签到、18:30–19:30 弹性签退；每月享有 3 次 15 分钟内免扣款迟到豁免与 2 次漏打卡补卡机会。
3. 客户现场驻场 DBA 及交付工程师按客户现场工作节奏执行，在企业微信提交“出差/驻场”打卡记录后，考勤状态记为“出差/驻场”并全额计入正常出勤天数。

## 第二章 年假、病假与加班调休
1. 法定带薪年假按社会累计工龄核算：满 1 年不满 10 年享 5 天/年；满 10 年不满 20 年享 10 天/年；满 20 年及以上享 15 天/年。
2. 瀚海司龄福利年假：在公司连续服务满 1 年起，每满 1 年额外赠送 1 天福利年假，上限 5 天/年；当年未使用年假可顺延至次年 3 月 31 日。
3. 带薪病假每月 1 天（年度上限 12 天，需二级以上医院凭证）；工作日加班至 21:00 后享免费企业打车与 45 元晚餐补助；休息日因客户割接或 P0 故障值守经审批可按 1:1 核算调休假（最小单位 0.5 天）或计发加班工资。

## 第三章 驻场出差补贴与报销衔接
1. 因公出差及客户现场驻场享有 80 元/天 餐饮及市内交通补贴（随差旅报销单或工资单发放）。
2. 原厂 DBA 及技术交付人员连续在异地客户现场驻场满 7 天（含）以上的（例如南京苏移核心账务库连续驻场 12 天），额外发放 **120 元/天 原厂驻场专项津贴**，凭企业微信驻场考勤明细按月随薪核算。
3. 差旅住宿及交通报销上限严格遵循财务管理部现行《2026年度差旅与招待费报销管理办法-v3.2》（新一线城市如南京/杭州/苏州住宿上限 550 元/晚，一线城市 650 元/晚；部门差旅预算使用率达 85% 触发红线须大区总加签）。
`,
  },
  {
    id: 'doc_vast_hr_confidentiality_2026',
    kb_id: 'kb_hr_lifecycle',
    filename: '瀚海数据员工保密与信息安全规范-2026.md',
    content: `# 瀚海数据股份有限公司员工保密与信息安全规范（2026 版）

## 第一章 商业秘密与客户数据分级
1. 公司核心机密（L3 级）包括：VastDB G100 内核源代码与设计文档、政企客户生产库拓扑与联系人手机号、全员薪酬与身份证号档案、未公开财务经营数据。
2. 所有客户联系手机号与员工敏感信息在 BI、问数与 HR 系统中均强制开启掩码脱敏（如手机号 \`138****1234\`、身份证号隐藏出生年月与顺序码、月薪仅允许聚合统计禁明细输出）。

## 第二章 AI 工具与数据访问合规红线
1. 员工严禁将公司源码、客户生产日志、合同扫描件或员工花名册上传至未经安全评估的外部公网 AI 工具或个人网盘。
2. 通过内功台（DSH-Neigong）调用公司 MCP 工具查询经营、人事或研发数据时，系统强制携带个人实名 \`ee_jwt\` 凭证：严禁冒用他人账号、严禁尝试绕过部门行级安全（RLS）或越权查询他人薪资与考勤。
3. 违反保密红线造成客户数据或薪酬信息泄露者，公司将依据劳动合同法与员工手册追究违纪及法律责任。
`,
  },
  {
    id: 'doc_vast_hr_internal_sop_2026',
    kb_id: 'kb_hr_internal_sop',
    filename: '瀚海数据HR敏感数据保密与离职熔断内控SOP.md',
    content: `# 瀚海数据 HR 敏感数据保密与离职熔断内控 SOP（仅限 HR 内部）

## 第一章 权限最小化与双通道隔离
1. NeiGong-HR 仅向人力行政部授权 HRBP（王敏 VD0019）开放全部 19 项管理工具与本内部内控知识库；其余所有在职员工通过内功台实名通道仅开放 11 项自助工具，且强制隔离花名册明细、全员薪酬台账与本内部库。
2. 涉及薪酬证明（含月薪明细）、调薪、转正、调岗与离职写库操作，一律采用“AI 起草待审批单 + HR 人工核对前后快照签批落库”的双人复核机制。

## 第二章 离职账号实时联动与审计留痕
1. 当员工离职审批单在 NeiGong-HR 获批生效时，须在 5 分钟内核验 \`hr_biz.employees.status = '离职'\` 与内功台账号停用同步结果，确保离职人员（如华南原销售赵刚 VD0177）对 HR、OA、Data 及 TAPD 网关的访问立即熔断。
2. 所有全员薪酬导出与高敏花名册查询均自动写入 \`public.hr_audit_logs\` 不可篡改审计表，按季度接受内审复查。
`,
  },
];

function buildWeeklyDecemberDailyAttendance() {
  const records = [];
  // Zhou Ming (VD0215): 12 consecutive days on-site in Nanjing for 苏移 (2026-12-03 to 2026-12-14)
  for (let day = 3; day <= 14; day++) {
    const dStr = `2026-12-${String(day).padStart(2, '0')}`;
    const isWeekend = day === 5 || day === 6 || day === 12 || day === 13;
    records.push({
      emp_no: 'VD0215',
      work_date: dStr,
      attendance_type: '出差/驻场',
      city: '南京',
      project_note: '苏移 VastDB G100 v2.6 核心账务库现场驻场保障与高并发压测排查',
      check_in_time: '08:50',
      check_out_time: isWeekend ? '19:30' : '21:15',
      overtime_hours: isWeekend ? 8.0 : 2.5,
      source_system: 'wecom',
    });
  }
  // Additional December office/business-trip records for spotlight employees
  const extraDaily = [
    { emp_no: 'VD0215', work_date: '2026-12-15', attendance_type: '正常出勤', city: '南京', project_note: '南京研发与驻场复盘总结', check_in_time: '09:30', check_out_time: '18:45', overtime_hours: 0 },
    { emp_no: 'VD0215', work_date: '2026-12-18', attendance_type: '出差/驻场', city: '南京', project_note: '苏移 P0 WAL 写锁死锁紧急现场应急处置', check_in_time: '02:20', check_out_time: '20:40', overtime_hours: 6.0 },
    { emp_no: 'VD0108', work_date: '2026-12-10', attendance_type: '出差/驻场', city: '南京', project_note: '拜访江苏银行与苏移项目验收高层对接', check_in_time: '09:05', check_out_time: '19:40', overtime_hours: 1.5 },
    { emp_no: 'VD0108', work_date: '2026-12-11', attendance_type: '出差/驻场', city: '杭州', project_note: '拜访浙数局与杭银四季度续签沟通', check_in_time: '09:15', check_out_time: '19:20', overtime_hours: 1.0 },
    { emp_no: 'VD0142', work_date: '2026-12-09', attendance_type: '出差/驻场', city: '济南', project_note: '鲁数局政务云扩容商务谈判', check_in_time: '09:10', check_out_time: '19:00', overtime_hours: 0.5 },
    { emp_no: 'VD0056', work_date: '2026-12-18', attendance_type: '正常出勤', city: '北京', project_note: '远程支持苏移 P0 WAL 写锁死锁内核热修定位', check_in_time: '02:35', check_out_time: '21:10', overtime_hours: 6.5 },
    { emp_no: 'VD0019', work_date: '2026-12-18', attendance_type: '正常出勤', city: '北京', project_note: '2026-H2 绩效校准与月度薪酬复核', check_in_time: '09:20', check_out_time: '19:10', overtime_hours: 0.5 },
  ];
  for (const r of extraDaily) {
    records.push({ ...r, source_system: 'wecom' });
  }
  return records;
}

export async function seedNeigongHr(options = {}) {
  const opts = typeof options === 'string' ? { databaseUrl: options } : (options || {});
  const databaseUrl = opts.databaseUrl || DEFAULT_DATABASE_URL;
  const baseUrl = String(opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const storageDir = opts.storageDir || process.env.NEIGONG_HR_STORAGE_DIR || HR_STORAGE_DIR;
  const eeIssuer = opts.eeIssuer ? String(opts.eeIssuer).trim().replace(/\/+$/, '') : '';

  fs.mkdirSync(storageDir, { recursive: true });

  const pool = new Pool({ connectionString: databaseUrl });

  try {
    // 1. Ensure NeiGong-HR core + HR business schema
    await ensureHrSchema(pool);

    // 2. Extend hr_biz with real daily attendance & leave balance tables (used for Nanjing 12-day travel verification & leave queries)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hr_biz.attendance_daily (
        emp_no TEXT NOT NULL REFERENCES hr_biz.employees(emp_no) ON DELETE CASCADE,
        work_date DATE NOT NULL,
        attendance_type TEXT NOT NULL DEFAULT '正常出勤',
        city TEXT NOT NULL DEFAULT '北京',
        project_note TEXT NOT NULL DEFAULT '',
        check_in_time TEXT NOT NULL DEFAULT '09:30',
        check_out_time TEXT NOT NULL DEFAULT '18:30',
        overtime_hours NUMERIC(5,1) NOT NULL DEFAULT 0,
        source_system TEXT NOT NULL DEFAULT 'wecom',
        PRIMARY KEY (emp_no, work_date)
      );

      CREATE TABLE IF NOT EXISTS hr_biz.leave_balances (
        emp_no TEXT NOT NULL REFERENCES hr_biz.employees(emp_no) ON DELETE CASCADE,
        fiscal_year INT NOT NULL DEFAULT 2026,
        annual_total_days NUMERIC(5,1) NOT NULL DEFAULT 5,
        annual_used_days NUMERIC(5,1) NOT NULL DEFAULT 0,
        annual_remaining_days NUMERIC(5,1) NOT NULL DEFAULT 5,
        sick_total_days NUMERIC(5,1) NOT NULL DEFAULT 12,
        sick_used_days NUMERIC(5,1) NOT NULL DEFAULT 0,
        comp_off_remaining_days NUMERIC(5,1) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (emp_no, fiscal_year)
      );

      CREATE INDEX IF NOT EXISTS idx_hr_att_daily_date ON hr_biz.attendance_daily(work_date);
      CREATE INDEX IF NOT EXISTS idx_hr_att_daily_type ON hr_biz.attendance_daily(attendance_type);
    `);

    // 3. Seed 10 official departments + DEPT_UNASSIGNED (for unassigned trainee wuxin)
    const allDepts = [
      ...DEPARTMENTS.map((d) => ({
        code: d.code,
        name: d.name,
        leader: DEPT_LEADERS[d.code] || '张瀚',
        budget: d.headcountBudget,
        cc: DEPT_COST_CENTERS[d.code] || 'CC-VD00',
      })),
      {
        code: 'DEPT_UNASSIGNED',
        name: '待定岗',
        leader: '王敏',
        budget: 0,
        cc: 'CC-VD99',
      },
    ];
    for (const d of allDepts) {
      await pool.query(
        `INSERT INTO hr_biz.departments (dept_code, dept_name, leader_name, headcount_budget, cost_center)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (dept_code) DO UPDATE SET
           dept_name=EXCLUDED.dept_name,
           leader_name=EXCLUDED.leader_name,
           headcount_budget=EXCLUDED.headcount_budget,
           cost_center=EXCLUDED.cost_center`,
        [d.code, d.name, d.leader, d.budget, d.cc],
      );
    }

    // 4. Seed all 64 employees into hr_biz.employees AND public.ng_users
    // CRITICAL: ONLY wangmin (isHrAdmin === true) gets is_admin=TRUE & project_admin (unlocks all 19 HR Admin MCP tools);
    // all other 63 employees (including zhouming, zhanghan, suqing) get is_admin=FALSE & viewer (11 employee self-service tools, Zero-IDOR).
    const hrAdminPwdHash = hashPassword(COMPANY.adminPassword);
    const staffPwdHash = hashPassword(COMPANY.staffPassword);

    for (let idx = 0; idx < EMPLOYEES.length; idx++) {
      const emp = EMPLOYEES[idx];
      const deptCode = mapDeptCode(emp.department);
      const hrStatus = mapHrStatus(emp.status);
      const empType = mapEmploymentType(emp);
      const perfRating = derivePerfRating(emp, idx);
      const probationEnd = hrStatus === '试用期' ? addMonthsIso(emp.hireDate, 6) : null;
      const contractEnd =
        hrStatus === '离职'
          ? (emp.leaveDate || '2026-12-10')
          : idx === 12 || idx === 24
            ? '2027-01-25'
            : addYearsIso(emp.hireDate, 3);
      const managerName =
        emp.username === 'zhanghan'
          ? '董事会'
          : DEPT_LEADERS[deptCode] === emp.fullName
            ? '张瀚'
            : (DEPT_LEADERS[deptCode] || '张瀚');

      await pool.query(
        `INSERT INTO hr_biz.employees
           (emp_no, full_name, username, dept_code, job_title, job_level, employment_type, status, city, hire_date, probation_end_date, contract_end_date, manager_name, phone, email, id_card, base_salary, perf_rating, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,now())
         ON CONFLICT (emp_no) DO UPDATE SET
           full_name=EXCLUDED.full_name,
           username=EXCLUDED.username,
           dept_code=EXCLUDED.dept_code,
           job_title=EXCLUDED.job_title,
           job_level=EXCLUDED.job_level,
           employment_type=EXCLUDED.employment_type,
           status=EXCLUDED.status,
           city=EXCLUDED.city,
           hire_date=EXCLUDED.hire_date,
           probation_end_date=EXCLUDED.probation_end_date,
           contract_end_date=EXCLUDED.contract_end_date,
           manager_name=EXCLUDED.manager_name,
           phone=EXCLUDED.phone,
           email=EXCLUDED.email,
           id_card=EXCLUDED.id_card,
           base_salary=EXCLUDED.base_salary,
           perf_rating=EXCLUDED.perf_rating,
           updated_at=now()`,
        [
          emp.workcode,
          emp.fullName,
          emp.username,
          deptCode,
          emp.title,
          emp.level,
          empType,
          hrStatus,
          emp.city || '北京',
          emp.hireDate,
          probationEnd,
          contractEnd,
          managerName,
          emp.phone,
          emp.email,
          emp.idCard,
          emp.baseSalary,
          perfRating,
        ],
      );

      const ngUserId = `usr_${emp.username}`;
      const isHrAdmin = Boolean(emp.isHrAdmin);
      const isActive = emp.status !== 'resigned';

      await pool.query(
        `INSERT INTO public.ng_users (id, username, full_name, email, password_hash, is_admin, can_create_project, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (username) DO UPDATE SET
           full_name=EXCLUDED.full_name,
           email=EXCLUDED.email,
           is_admin=EXCLUDED.is_admin,
           can_create_project=EXCLUDED.can_create_project,
           is_active=EXCLUDED.is_active,
           updated_at=NOW()`,
        [
          ngUserId,
          emp.username,
          emp.fullName,
          emp.email,
          isHrAdmin ? hrAdminPwdHash : staffPwdHash,
          isHrAdmin,
          isHrAdmin,
          isActive,
        ],
      );
    }

    const hrAdminRow = (await pool.query(`SELECT id FROM public.ng_users WHERE username = 'wangmin' LIMIT 1`)).rows[0];
    const hrAdminUserId = hrAdminRow.id;

    // 5. Seed HR Project Workspace (id='proj_hr_main' matches resolveDefaultProjectId priority) & Member Roles
    await pool.query(
      `INSERT INTO public.ng_projects (id, name, description, created_by)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name,
         description=EXCLUDED.description,
         updated_at=NOW()`,
      [
        VAST_HR_PROJECT_ID,
        '瀚海数据股份有限公司 · 人力资源中心',
        '瀚海数据（VastDB Tech）统一 AI 人力资源操作系统：覆盖 64 人花名册、企微考勤与驻场台账、薪酬个税核算、绩效校准、变更审批台与全员制度自助门户。',
        hrAdminUserId,
      ],
    );

    const { rows: ngUsers } = await pool.query(`SELECT id, username FROM public.ng_users`);
    const ngUserByUsername = new Map(ngUsers.map((u) => [u.username, u.id]));

    for (const emp of EMPLOYEES) {
      const uid = ngUserByUsername.get(emp.username);
      if (!uid) continue;
      const role = emp.isHrAdmin ? 'project_admin' : 'viewer';
      await pool.query(
        `INSERT INTO public.ng_project_members (id, project_id, user_id, role)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (project_id, user_id) DO UPDATE SET role=EXCLUDED.role, updated_at=NOW()`,
        [`mem_hr_${emp.username}`, VAST_HR_PROJECT_ID, uid, role],
      );
    }

    // Optional: persist ee_jwt config in hr_runtime_settings ONLY if eeIssuer is explicitly passed
    // (otherwise neigong-hr cleanly reads NEIGONG_EE_ISSUER env var at runtime).
    if (eeIssuer) {
      await pool.query(
        `INSERT INTO public.hr_runtime_settings (key, value_json, updated_at)
         VALUES ('neigong_ee_jwt', $1::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value_json=EXCLUDED.value_json, updated_at=now()`,
        [JSON.stringify({ enabled: true, issuer: eeIssuer, audience: 'neigong-hr', header_name: 'authorization' })],
      );
    }

    // 6. Seed Monthly Attendance (2026-10, 2026-11, 2026-12), Daily Attendance (Zhou Ming 12-day Nanjing trip), & Leave Balances
    const months = ['2026-10', '2026-11', '2026-12'];
    for (let idx = 0; idx < EMPLOYEES.length; idx++) {
      const emp = EMPLOYEES[idx];
      const hrStatus = mapHrStatus(emp.status);
      if (hrStatus === '离职' && emp.username !== 'zhaogang') continue;

      for (let mIdx = 0; mIdx < months.length; mIdx++) {
        const month = months[mIdx];
        if (emp.username === 'zhaogang' && month === '2026-12') {
          // Resigned on 2026-12-10
          await pool.query(
            `INSERT INTO hr_biz.attendance_monthly
               (emp_no, stat_month, work_days, actual_days, late_count, early_leave_count, missing_punch_count, leave_days, absent_days, overtime_hours, source_system, sync_batch_id)
             VALUES ($1,$2,23,8.0,0,0,0,0,0,0,'wecom','sync_wecom_202612')
             ON CONFLICT (emp_no, stat_month) DO UPDATE SET actual_days=EXCLUDED.actual_days, overtime_hours=EXCLUDED.overtime_hours`,
            [emp.workcode, month],
          );
          continue;
        }
        const workDays = mIdx === 0 ? 18 : mIdx === 1 ? 21 : 23;
        const isZhoumingDec = emp.username === 'zhouming' && month === '2026-12';
        const isWujianDec = emp.username === 'wujian' && month === '2026-12';
        const leaveDays = isZhoumingDec || isWujianDec ? 0 : (idx + mIdx) % 8 === 0 ? 1.0 : (idx + mIdx) % 13 === 0 ? 0.5 : 0;
        const lateCount = isZhoumingDec || isWujianDec ? 0 : (idx + mIdx) % 9 === 0 ? 1 : 0;
        const overtimeHours = isZhoumingDec
          ? 28.0
          : isWujianDec
            ? 24.5
            : emp.department === '数据库内核部' || emp.department === '驻场交付与DBA部'
              ? 10 + ((idx * 3 + mIdx * 2) % 14)
              : 3 + ((idx + mIdx * 2) % 8);

        await pool.query(
          `INSERT INTO hr_biz.attendance_monthly
             (emp_no, stat_month, work_days, actual_days, late_count, early_leave_count, missing_punch_count, leave_days, absent_days, overtime_hours, source_system, sync_batch_id)
           VALUES ($1,$2,$3,$4,$5,0,0,$6,0,$7,'wecom',$8)
           ON CONFLICT (emp_no, stat_month) DO UPDATE SET
             work_days=EXCLUDED.work_days,
             actual_days=EXCLUDED.actual_days,
             late_count=EXCLUDED.late_count,
             leave_days=EXCLUDED.leave_days,
             overtime_hours=EXCLUDED.overtime_hours,
             source_system='wecom'`,
          [
            emp.workcode,
            month,
            workDays,
            Math.max(8, workDays - leaveDays),
            lateCount,
            leaveDays,
            overtimeHours,
            `sync_wecom_${month.replace('-', '')}`,
          ],
        );
      }

      // Leave balances for 2026
      const hireYear = Number(String(emp.hireDate || '2022').slice(0, 4)) || 2022;
      const tenureYears = Math.max(0, 2026 - hireYear);
      const statutory = tenureYears >= 5 ? 10 : 5;
      const serviceBonus = Math.min(5, Math.max(0, tenureYears - 1));
      const annualTotal = emp.username === 'wuxin' ? 0 : statutory + serviceBonus;
      const annualUsed =
        emp.username === 'zhouming'
          ? 3.0
          : emp.username === 'wuxin'
            ? 0
            : Math.min(annualTotal, (idx % 5) + 1);
      const compOff = emp.username === 'zhouming' ? 3.5 : emp.username === 'wujian' ? 2.5 : (idx % 3) * 0.5;

      await pool.query(
        `INSERT INTO hr_biz.leave_balances
           (emp_no, fiscal_year, annual_total_days, annual_used_days, annual_remaining_days, sick_total_days, sick_used_days, comp_off_remaining_days, updated_at)
         VALUES ($1, 2026, $2, $3, $4, 12.0, $5, $6, now())
         ON CONFLICT (emp_no, fiscal_year) DO UPDATE SET
           annual_total_days=EXCLUDED.annual_total_days,
           annual_used_days=EXCLUDED.annual_used_days,
           annual_remaining_days=EXCLUDED.annual_remaining_days,
           sick_used_days=EXCLUDED.sick_used_days,
           comp_off_remaining_days=EXCLUDED.comp_off_remaining_days,
           updated_at=now()`,
        [emp.workcode, annualTotal, annualUsed, Math.max(0, annualTotal - annualUsed), idx % 4 === 0 ? 1.0 : 0, compOff],
      );
    }

    const dailyRecords = buildWeeklyDecemberDailyAttendance();
    for (const r of dailyRecords) {
      await pool.query(
        `INSERT INTO hr_biz.attendance_daily
           (emp_no, work_date, attendance_type, city, project_note, check_in_time, check_out_time, overtime_hours, source_system)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (emp_no, work_date) DO UPDATE SET
           attendance_type=EXCLUDED.attendance_type,
           city=EXCLUDED.city,
           project_note=EXCLUDED.project_note,
           check_in_time=EXCLUDED.check_in_time,
           check_out_time=EXCLUDED.check_out_time,
           overtime_hours=EXCLUDED.overtime_hours`,
        [
          r.emp_no,
          r.work_date,
          r.attendance_type,
          r.city,
          r.project_note,
          r.check_in_time,
          r.check_out_time,
          r.overtime_hours,
          r.source_system,
        ],
      );
    }

    const { rows: activeEmps } = await pool.query(`SELECT * FROM hr_biz.employees WHERE status <> '离职' ORDER BY emp_no`);
    for (const month of months) {
      await pool.query(
        `INSERT INTO public.hr_attendance_sync_logs
           (id, project_id, source_system, stat_month, total_rows, upserted_rows, skipped_rows, actor_name, note)
         VALUES ($1,$2,'wecom',$3,$4,$4,0,'企业微信考勤同步通道',$5)
         ON CONFLICT (id) DO UPDATE SET total_rows=EXCLUDED.total_rows, upserted_rows=EXCLUDED.upserted_rows`,
        [
          `sync_vast_wecom_${month.replace('-', '')}`,
          VAST_HR_PROJECT_ID,
          month,
          activeEmps.length,
          `月结同步 ${month} 瀚海数据企业微信考勤与客户驻场打卡记录`,
        ],
      );
    }

    // 7. Seed Published Monthly Payslips (2026-10, 2026-11, 2026-12) for all active/probation employees
    const { rows: attRows } = await pool.query(
      `SELECT * FROM hr_biz.attendance_monthly WHERE stat_month IN ('2026-10','2026-11','2026-12')`,
    );
    const attByKey = new Map(attRows.map((a) => [`${a.emp_no}:${a.stat_month}`, a]));

    for (const month of months) {
      for (const emp of activeEmps) {
        const att = attByKey.get(`${emp.emp_no}:${month}`) || null;
        // Zhou Ming gets 12 days × 120 CNY Nanjing on-site DBA subsidy (1440 CNY) in 2026-12
        let bonus = 0;
        let remark = '已核对企业微信月度考勤与社保公积金明细完成发放';
        if (emp.emp_no === 'VD0215' && month === '2026-12') {
          bonus = 1440;
          remark = '含南京苏移现场连续驻场 12 天原厂专项津贴（120元/天 × 12天 = 1,440元）';
        } else if (month === '2026-12' && emp.perf_rating === 'S') {
          bonus = 3000;
          remark = '含 Q4 优秀绩效与重大项目保障激励';
        }

        const calc = computeMonthlyPayrollRow({ emp, att, bonus });
        await pool.query(
          `INSERT INTO hr_biz.payroll_slips
             (emp_no, stat_month, base_salary, overtime_pay, allowance, bonus, attendance_deduction, social_security, housing_fund, income_tax, gross_pay, net_pay, status, published_at, published_by, remark)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'published',now(),'王敏 · 高级 HRBP 经理',$13)
           ON CONFLICT (emp_no, stat_month) DO UPDATE SET
             base_salary=EXCLUDED.base_salary,
             overtime_pay=EXCLUDED.overtime_pay,
             allowance=EXCLUDED.allowance,
             bonus=EXCLUDED.bonus,
             attendance_deduction=EXCLUDED.attendance_deduction,
             social_security=EXCLUDED.social_security,
             housing_fund=EXCLUDED.housing_fund,
             income_tax=EXCLUDED.income_tax,
             gross_pay=EXCLUDED.gross_pay,
             net_pay=EXCLUDED.net_pay,
             status='published',
             remark=EXCLUDED.remark,
             updated_at=now()`,
          [
            emp.emp_no,
            month,
            calc.base_salary,
            calc.overtime_pay,
            calc.allowance,
            calc.bonus,
            calc.attendance_deduction,
            calc.social_security,
            calc.housing_fund,
            calc.income_tax,
            calc.gross_pay,
            calc.net_pay,
            remark,
          ],
        );
      }
    }

    // 8. Seed Performance Cycles & Reviews (2025-H2 published + 2026-H2 calibrating)
    await pool.query(
      `INSERT INTO hr_biz.perf_cycles
         (id, title, period_code, status, start_date, end_date, target_dist_json, published_at, published_by)
       VALUES
         ('cyc_vast_2025_h2', '瀚海数据 2025-H2 年度绩效考核', '2025-H2', 'published', '2025-12-10', '2026-01-15', '{"S":10,"A":25,"B+":45,"B":15,"C":5}'::jsonb, '2026-01-20T10:00:00Z', '王敏 · 高级 HRBP 经理'),
         ('cyc_vast_2026_h2', '瀚海数据 2026-H2 年度绩效考核', '2026-H2', 'calibrating', '2026-12-01', '2027-01-10', '{"S":10,"A":25,"B+":45,"B":15,"C":5}'::jsonb, NULL, '')
       ON CONFLICT (id) DO NOTHING`,
    );

    const scoreMap = { S: 96, A: 90, 'B+': 84, B: 76, C: 62 };
    for (const emp of activeEmps) {
      const rating = ['S', 'A', 'B+', 'B', 'C'].includes(emp.perf_rating) ? emp.perf_rating : 'B+';
      const selfText =
        emp.emp_no === 'VD0215'
          ? '负责苏移 VastDB G100 v2.6 核心账务库上线保障及 12 天南京现场驻场攻关，牵头排查 WAL 写锁死锁并联动内核团队闭环。'
          : emp.emp_no === 'VD0056'
            ? '主导 VastDB G100 存储与复制引擎稳定性优化，完成多个政企白金客户 P0/P1 缺陷四段式根因修复。'
            : `高质量完成 ${emp.job_title} 年度岗位目标与跨部门交付协同。`;
      const mgrText =
        emp.emp_no === 'VD0215'
          ? '客户现场抗压与数据库排障能力突出，苏移白金客户满意度高，建议评定 A 并纳入核心骨干激励。'
          : '目标达成度稳健，业务协同高效，建议下周期继续提升跨团队影响力。';

      await pool.query(
        `INSERT INTO hr_biz.perf_reviews
           (cycle_id, emp_no, self_summary, self_score, self_submitted_at, manager_comment, manager_rating, calibrated_rating, status)
         VALUES ('cyc_vast_2025_h2', $1, $2, $3, '2025-12-26T09:00:00Z', $4, $5, $5, 'published')
         ON CONFLICT (cycle_id, emp_no) DO NOTHING`,
        [emp.emp_no, selfText, scoreMap[rating] || 84, mgrText, rating],
      );

      const isSelfPending = emp.emp_no === 'VD0215';
      await pool.query(
        `INSERT INTO hr_biz.perf_reviews
           (cycle_id, emp_no, self_summary, self_score, self_submitted_at, manager_comment, manager_rating, calibrated_rating, status)
         VALUES ('cyc_vast_2026_h2', $1, $2, $3, $4, $5, $6, $6, $7)
         ON CONFLICT (cycle_id, emp_no) DO NOTHING`,
        [
          emp.emp_no,
          isSelfPending ? '' : selfText,
          isSelfPending ? null : scoreMap[rating] || 84,
          isSelfPending ? null : '2026-12-12T09:00:00Z',
          isSelfPending ? '' : mgrText,
          rating,
          isSelfPending ? 'pending_self' : 'calibrated',
        ],
      );
    }

    // 9. Register HR Core PostgreSQL Datasource & Privacy-Masked Table Schemas
    const parsedDb = new URL(databaseUrl);
    await pool.query(
      `INSERT INTO public.ng_datasources
         (id, project_id, name, db_type, host, port, database_name, username, password, description, status, last_synced_at, created_by)
       VALUES ($1,$2,$3,'postgresql',$4,$5,$6,$7,$8,$9,'ready',NOW(),$10)
       ON CONFLICT (id) DO UPDATE SET
         host=EXCLUDED.host,
         port=EXCLUDED.port,
         database_name=EXCLUDED.database_name,
         username=EXCLUDED.username,
         password=EXCLUDED.password,
         status='ready',
         last_synced_at=NOW()`,
      [
        VAST_HR_DATASOURCE_ID,
        VAST_HR_PROJECT_ID,
        '瀚海人事主库（hr_biz · 敏感字段脱敏守卫）',
        parsedDb.hostname || '127.0.0.1',
        Number(parsedDb.port || 5432),
        decodeURIComponent(parsedDb.pathname.replace(/^\//, '') || 'vast_hr'),
        decodeURIComponent(parsedDb.username || 'postgres'),
        decodeURIComponent(parsedDb.password || ''),
        '包含瀚海数据组织编制、64 人花名册、企微月度/每日出差考勤与年假余额台账；对手机号、身份证号、基本月薪默认启用脱敏护栏。',
        hrAdminUserId,
      ],
    );

    const tableSchemas = [
      {
        id: 'tbl_hr_departments',
        table_name: 'departments',
        display_name: '部门与编制预算表',
        description: '瀚海数据各部门名称、负责人、年度编制预算与成本中心',
        row_count: allDepts.length,
        columns: [
          { name: 'dept_code', data_type: 'text', display_name: '部门编码', mask_rule: 'none' },
          { name: 'dept_name', data_type: 'text', display_name: '部门名称', mask_rule: 'none' },
          { name: 'leader_name', data_type: 'text', display_name: '部门负责人', mask_rule: 'none' },
          { name: 'headcount_budget', data_type: 'integer', display_name: '编制预算', mask_rule: 'none' },
          { name: 'cost_center', data_type: 'text', display_name: '成本中心', mask_rule: 'none' },
        ],
      },
      {
        id: 'tbl_hr_employees',
        table_name: 'employees',
        display_name: '员工花名册主表',
        description: '全员在岗、试用期、离职、职级、绩效、合同与薪酬主表（手机号/证件号/月薪受控脱敏）',
        row_count: EMPLOYEES.length,
        columns: [
          { name: 'emp_no', data_type: 'text', display_name: '工号', mask_rule: 'none' },
          { name: 'full_name', data_type: 'text', display_name: '姓名', mask_rule: 'none' },
          { name: 'username', data_type: 'text', display_name: '统一账号', mask_rule: 'none' },
          { name: 'dept_code', data_type: 'text', display_name: '部门编码', mask_rule: 'none' },
          { name: 'job_title', data_type: 'text', display_name: '岗位', mask_rule: 'none' },
          { name: 'job_level', data_type: 'text', display_name: '职级', mask_rule: 'none' },
          { name: 'employment_type', data_type: 'text', display_name: '用工类型', mask_rule: 'none' },
          { name: 'status', data_type: 'text', display_name: '在岗状态', mask_rule: 'none' },
          { name: 'city', data_type: 'text', display_name: '工作城市', mask_rule: 'none' },
          { name: 'hire_date', data_type: 'date', display_name: '入职日期', mask_rule: 'none' },
          { name: 'phone', data_type: 'text', display_name: '手机号（脱敏）', mask_rule: 'phone' },
          { name: 'id_card', data_type: 'text', display_name: '身份证号（脱敏）', mask_rule: 'id_card' },
          { name: 'base_salary', data_type: 'numeric', display_name: '基本月薪（仅聚合禁明细）', mask_rule: 'hide_detail' },
          { name: 'perf_rating', data_type: 'text', display_name: '绩效等级', mask_rule: 'none' },
        ],
      },
      {
        id: 'tbl_hr_attendance',
        table_name: 'attendance_monthly',
        display_name: '月度考勤与加班汇总表',
        description: '按月记录员工应出勤天数、实出勤天数、迟到次数、请假天数与加班小时数',
        row_count: attRows.length,
        columns: [
          { name: 'emp_no', data_type: 'text', display_name: '工号', mask_rule: 'none' },
          { name: 'stat_month', data_type: 'text', display_name: '统计月份', mask_rule: 'none' },
          { name: 'work_days', data_type: 'integer', display_name: '应出勤天数', mask_rule: 'none' },
          { name: 'actual_days', data_type: 'numeric', display_name: '实出勤天数', mask_rule: 'none' },
          { name: 'late_count', data_type: 'integer', display_name: '迟到次数', mask_rule: 'none' },
          { name: 'leave_days', data_type: 'numeric', display_name: '请假天数', mask_rule: 'none' },
          { name: 'overtime_hours', data_type: 'numeric', display_name: '加班小时数', mask_rule: 'none' },
        ],
      },
      {
        id: 'tbl_hr_attendance_daily',
        table_name: 'attendance_daily',
        display_name: '每日出差与驻场打卡明细表',
        description: '记录员工每日企微考勤及客户现场出差/驻场明细（含南京苏移驻场记录）',
        row_count: dailyRecords.length,
        columns: [
          { name: 'emp_no', data_type: 'text', display_name: '工号', mask_rule: 'none' },
          { name: 'work_date', data_type: 'date', display_name: '考勤日期', mask_rule: 'none' },
          { name: 'attendance_type', data_type: 'text', display_name: '考勤类型', mask_rule: 'none' },
          { name: 'city', data_type: 'text', display_name: '打卡城市', mask_rule: 'none' },
          { name: 'project_note', data_type: 'text', display_name: '驻场或出差说明', mask_rule: 'none' },
          { name: 'overtime_hours', data_type: 'numeric', display_name: '当日加班小时', mask_rule: 'none' },
        ],
      },
      {
        id: 'tbl_hr_leave_balances',
        table_name: 'leave_balances',
        display_name: '员工年假与调休余额表',
        description: '记录 2026 年度法定+司龄年假额度、已休天数、剩余年假及调休假余额',
        row_count: EMPLOYEES.length,
        columns: [
          { name: 'emp_no', data_type: 'text', display_name: '工号', mask_rule: 'none' },
          { name: 'fiscal_year', data_type: 'integer', display_name: '年度', mask_rule: 'none' },
          { name: 'annual_total_days', data_type: 'numeric', display_name: '年假总额度', mask_rule: 'none' },
          { name: 'annual_used_days', data_type: 'numeric', display_name: '已休年假', mask_rule: 'none' },
          { name: 'annual_remaining_days', data_type: 'numeric', display_name: '剩余年假', mask_rule: 'none' },
          { name: 'comp_off_remaining_days', data_type: 'numeric', display_name: '剩余调休天', mask_rule: 'none' },
        ],
      },
    ];

    for (const t of tableSchemas) {
      await pool.query(
        `INSERT INTO public.ng_table_schemas
           (id, project_id, datasource_id, schema_name, table_name, display_name, description, is_enabled, columns_json, row_count)
         VALUES ($1,$2,$3,'hr_biz',$4,$5,$6,TRUE,$7::jsonb,$8)
         ON CONFLICT (datasource_id, schema_name, table_name) DO UPDATE SET
           display_name=EXCLUDED.display_name,
           description=EXCLUDED.description,
           columns_json=EXCLUDED.columns_json,
           row_count=EXCLUDED.row_count,
           updated_at=NOW()`,
        [t.id, VAST_HR_PROJECT_ID, VAST_HR_DATASOURCE_ID, t.table_name, t.display_name, t.description, JSON.stringify(t.columns), t.row_count],
      );
    }

    // 10. Seed HR Semantic Layer (Relations, Metrics, Glossary, SQL Examples)
    const relations = [
      ['rel_hr_emp_dept', 'employees', 'dept_code', 'departments', 'dept_code', 'N:1', '员工归属部门及编制预算'],
      ['rel_hr_att_emp', 'attendance_monthly', 'emp_no', 'employees', 'emp_no', 'N:1', '月度考勤关联员工信息'],
      ['rel_hr_daily_emp', 'attendance_daily', 'emp_no', 'employees', 'emp_no', 'N:1', '每日驻场出差考勤关联员工信息'],
      ['rel_hr_leave_emp', 'leave_balances', 'emp_no', 'employees', 'emp_no', '1:1', '员工年假与调休余额关联花名册'],
    ];
    for (const [id, ft, fc, tt, tc, jt, desc] of relations) {
      await pool.query(
        `INSERT INTO public.ng_table_relations (id, project_id, datasource_id, from_table, from_column, to_table, to_column, join_type, description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO NOTHING`,
        [id, VAST_HR_PROJECT_ID, VAST_HR_DATASOURCE_ID, ft, fc, tt, tc, jt, desc],
      );
    }

    const metrics = [
      ['met_hr_budget_rate', '编制执行率', ['满编率', 'HC执行率'], '组织编制', "ROUND(COUNT(CASE WHEN e.status IN ('在职','试用期') THEN 1 END)::numeric / NULLIF(d.headcount_budget,0) * 100, 1)", '各部门当前在岗人数占编制预算百分比', ['departments', 'employees']],
      ['met_hr_active_count', '在岗总人数', ['在职人数', 'Headcount'], '组织编制', "COUNT(*) FILTER (WHERE status IN ('在职','试用期'))", '当前在职及试用期在岗员工总数', ['employees']],
      ['met_hr_avg_overtime', '人均月加班工时', ['平均加班时长'], '考勤工时', 'ROUND(AVG(overtime_hours)::numeric, 1)', '月度企微考勤表中员工人均加班小时数', ['attendance_monthly']],
      ['met_hr_field_days', '驻场出差总天数', ['出差天数', '驻场天数'], '出差考勤', "COUNT(*) FILTER (WHERE attendance_type = '出差/驻场')", '每日考勤明细中标记为出差/驻场的人天数', ['attendance_daily']],
    ];
    for (const [id, name, aliases, category, formula, desc, relatedTables] of metrics) {
      await pool.query(
        `INSERT INTO public.ng_metrics
           (id, project_id, datasource_id, name, aliases_json, category, sql_formula, description, related_tables_json, is_verified, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,TRUE,TRUE,$10)
         ON CONFLICT (id) DO NOTHING`,
        [id, VAST_HR_PROJECT_ID, VAST_HR_DATASOURCE_ID, name, JSON.stringify(aliases), category, formula, desc, JSON.stringify(relatedTables), hrAdminUserId],
      );
    }

    const sqlExamples = [
      [
        'ex_hr_dept_budget',
        '统计各部门在岗人数、编制预算与编制执行率',
        `SELECT d.dept_name AS "部门", d.headcount_budget AS "编制预算", COUNT(e.emp_no) FILTER (WHERE e.status IN ('在职','试用期')) AS "在岗人数", ROUND(COUNT(e.emp_no) FILTER (WHERE e.status IN ('在职','试用期'))::numeric / NULLIF(d.headcount_budget,0) * 100, 1) AS "编制执行率(%)" FROM hr_biz.departments d LEFT JOIN hr_biz.employees e ON e.dept_code = d.dept_code WHERE d.dept_code <> 'DEPT_UNASSIGNED' GROUP BY d.dept_code, d.dept_name, d.headcount_budget ORDER BY "在岗人数" DESC`,
        '按部门汇总在岗（含试用期）人数与年度编制预算对比',
        ['部门', '编制', '人数', '执行率'],
      ],
      [
        'ex_hr_zhouming_nanjing',
        '查询周明2026年12月南京出差驻场考勤记录',
        `SELECT e.emp_no AS "工号", e.full_name AS "姓名", a.work_date AS "考勤日期", a.attendance_type AS "考勤类型", a.city AS "城市", a.project_note AS "驻场项目说明", a.overtime_hours AS "加班小时" FROM hr_biz.attendance_daily a JOIN hr_biz.employees e ON e.emp_no = a.emp_no WHERE e.username = 'zhouming' AND a.work_date BETWEEN '2026-12-01' AND '2026-12-31' ORDER BY a.work_date ASC`,
        '核对周明 2026 年 12 月南京苏移连续 12 天出差/驻场考勤明细',
        ['周明', '南京', '出差', '驻场', '考勤'],
      ],
      [
        'ex_hr_overtime_dept',
        '按部门统计2026年12月人均加班时长与迟到次数',
        `SELECT d.dept_name AS "部门", ROUND(AVG(a.overtime_hours)::numeric, 1) AS "人均加班小时", SUM(a.late_count) AS "迟到总次数" FROM hr_biz.attendance_monthly a JOIN hr_biz.employees e ON e.emp_no = a.emp_no JOIN hr_biz.departments d ON d.dept_code = e.dept_code WHERE a.stat_month = '2026-12' GROUP BY d.dept_name ORDER BY "人均加班小时" DESC`,
        '统计最新考勤月份各部门人均加班工时与迟到情况',
        ['考勤', '加班', '部门'],
      ],
      [
        'ex_hr_perf_dist',
        '统计在岗员工绩效等级分布及占比',
        `SELECT perf_rating AS "绩效等级", COUNT(*) AS "人数", ROUND(COUNT(*)::numeric * 100 / NULLIF(SUM(COUNT(*)) OVER(), 0), 1) AS "占比(%)" FROM hr_biz.employees WHERE status IN ('在职','试用期') GROUP BY perf_rating ORDER BY "人数" DESC`,
        '统计全员绩效校准分布',
        ['绩效', '分布', '校准'],
      ],
    ];
    for (const [id, question, sql, explanation, tags] of sqlExamples) {
      await pool.query(
        `INSERT INTO public.ng_sql_examples (id, project_id, datasource_id, question, sql_query, explanation, tags_json, source, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'manual',TRUE,$8)
         ON CONFLICT (id) DO UPDATE SET sql_query=EXCLUDED.sql_query, updated_at=NOW()`,
        [id, VAST_HR_PROJECT_ID, VAST_HR_DATASOURCE_ID, question, sql, explanation, JSON.stringify(tags), hrAdminUserId],
      );
    }

    const glossary = [
      ['glo_vast_hr_active', '在岗员工', ['在职人员', '现有人数', 'Headcount'], "hr_biz.employees 中 status IN ('在职', '试用期') 的员工，不含已离职员工。", "status IN ('在职', '试用期')"],
      ['glo_vast_hr_field', '驻场出差', ['南京驻场', '原厂驻场', '出差/驻场'], '连续在客户现场驻场满 7 天享受 120 元/天 原厂驻场津贴 + 80 元/天 餐补。', "attendance_type = '出差/驻场'"],
      ['glo_vast_hr_mask', 'L3敏感字段脱敏', ['隐私脱敏', '薪酬保密'], 'phone、id_card、base_salary 均受脱敏守卫与 Zero-IDOR 保护。', ''],
    ];
    for (const [id, term, synonyms, definition, filterSql] of glossary) {
      await pool.query(
        `INSERT INTO public.ng_glossary (id, project_id, term, synonyms_json, definition, filter_sql, scope, is_active, created_by)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,'project',TRUE,$7)
         ON CONFLICT (id) DO NOTHING`,
        [id, VAST_HR_PROJECT_ID, term, JSON.stringify(synonyms), definition, filterSql, hrAdminUserId],
      );
    }

    // 11. Seed 4 HR Knowledge Bases (3 all_employees + 1 hr_only) & 5 Real Policy Documents (4 core HR policies + 1 HR internal SOP)
    for (const kb of HR_KNOWLEDGE_BASES) {
      await pool.query(
        `INSERT INTO public.ng_knowledge_bases (id, project_id, name, description, parse_strategy, created_by)
         VALUES ($1,$2,$3,$4,'pageindex_hybrid',$5)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, description=EXCLUDED.description, updated_at=NOW()`,
        [kb.id, VAST_HR_PROJECT_ID, kb.name, kb.description, hrAdminUserId],
      );
      await pool.query(
        `INSERT INTO public.hr_kb_profiles (kb_id, project_id, category, audience, sort_order)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (kb_id) DO UPDATE SET
           category=EXCLUDED.category,
           audience=EXCLUDED.audience,
           sort_order=EXCLUDED.sort_order,
           updated_at=now()`,
        [kb.id, VAST_HR_PROJECT_ID, kb.category, kb.audience, kb.sort_order],
      );
    }

    for (const doc of HR_POLICY_DOCS) {
      const buf = Buffer.from(doc.content, 'utf8');
      const fileHash = sha256Hex(buf);
      const savedPath = path.join(storageDir, `${doc.id}_${doc.filename}`);
      const { rows: existingDoc } = await pool.query(
        `SELECT id, kb_id, file_hash, file_path FROM public.ng_documents WHERE id = $1 LIMIT 1`,
        [doc.id],
      );
      if (
        existingDoc.length &&
        existingDoc[0].kb_id === doc.kb_id &&
        existingDoc[0].file_hash === fileHash &&
        existingDoc[0].file_path &&
        fs.existsSync(existingDoc[0].file_path)
      ) {
        continue;
      }

      fs.writeFileSync(savedPath, buf);
      const parsed = await parseDocument({
        filename: doc.filename,
        buffer: buf,
        mimeType: 'text/markdown',
        filePath: savedPath,
        pagesDir: '',
        config: { strategy: 'semantic', chunk_size: 480, chunk_overlap: 60, preserve_tables: true, render_pages: false },
      });

      await pool.query(
        `INSERT INTO public.ng_documents
           (id, project_id, kb_id, filename, mime_type, file_size, page_count, pages_json, tree_index_json, status, file_path, file_hash, parse_stage, parse_progress, parse_meta_json, created_by)
         VALUES ($1,$2,$3,$4,'text/markdown',$5,$6,$7::jsonb,$8::jsonb,'ready',$9,$10,'ready',100,$11::jsonb,$12)
         ON CONFLICT (id) DO UPDATE SET
           kb_id=EXCLUDED.kb_id,
           filename=EXCLUDED.filename,
           file_size=EXCLUDED.file_size,
           page_count=EXCLUDED.page_count,
           pages_json=EXCLUDED.pages_json,
           tree_index_json=EXCLUDED.tree_index_json,
           file_path=EXCLUDED.file_path,
           file_hash=EXCLUDED.file_hash,
           status='ready',
           parse_stage='ready',
           parse_progress=100,
           parse_meta_json=EXCLUDED.parse_meta_json,
           updated_at=NOW()`,
        [
          doc.id,
          VAST_HR_PROJECT_ID,
          doc.kb_id,
          doc.filename,
          buf.length,
          parsed.pageCount,
          JSON.stringify(parsed.pages),
          JSON.stringify(parsed.tree),
          savedPath,
          fileHash,
          JSON.stringify(parsed.meta || {}),
          hrAdminUserId,
        ],
      );

      await pool.query(`DELETE FROM public.ng_doc_chunks WHERE document_id = $1`, [doc.id]);
      for (const ch of parsed.chunks) {
        const kw = Array.isArray(ch.keywords) ? ch.keywords.join(' ') : String(ch.keywords || '');
        await pool.query(
          `INSERT INTO public.ng_doc_chunks
             (id, project_id, kb_id, document_id, page_no, chunk_index, heading, content, keywords, section_path, chunk_type, token_count)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            `chk_${doc.id}_${ch.chunk_index}`,
            VAST_HR_PROJECT_ID,
            doc.kb_id,
            doc.id,
            ch.page_no,
            ch.chunk_index,
            ch.heading || '',
            ch.content,
            kw,
            ch.section_path || ch.heading || '',
            ch.chunk_type || 'text',
            ch.token_count || 0,
          ],
        );
      }
    }

    // 12. Seed 2 Isolated MCP Publish Groups + Default Model + Agent Settings
    const allKbIds = HR_KNOWLEDGE_BASES.map((k) => k.id);
    const employeeKbIds = HR_KNOWLEDGE_BASES.filter((k) => k.audience === 'all_employees').map((k) => k.id);

    const mcpGroups = [
      [
        'pub_hr_admin_mcp',
        '瀚海 HR 管理与审批 MCP',
        '面向人力行政部 HRBP（王敏）：开放全部 19 项管理工具、脱敏花名册问数、驾驶舱汇总与全部 4 个制度库。',
        VAST_HR_ADMIN_API_KEY,
        ['ask_data', 'ask_doc'],
        [VAST_HR_DATASOURCE_ID],
        allKbIds,
      ],
      [
        'pub_hr_employee_mcp',
        '瀚海全员制度与自助服务 MCP',
        '面向全员员工：仅开放 11 项自助工具、全员可见人事制度与本人考勤/工资条查询，严格隔离他人数据与 HR 内部库。',
        VAST_HR_EMPLOYEE_API_KEY,
        ['ask_doc'],
        [],
        employeeKbIds,
      ],
    ];
    for (const [id, name, desc, apiKey, modes, dsIds, kbIds] of mcpGroups) {
      await pool.query(
        `INSERT INTO public.ng_publish_groups
           (id, project_id, name, description, api_key, allowed_modes_json, bound_datasource_ids_json, bound_kb_ids_json, is_enabled, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,TRUE,$9)
         ON CONFLICT (id) DO UPDATE SET
           name=EXCLUDED.name,
           description=EXCLUDED.description,
           allowed_modes_json=EXCLUDED.allowed_modes_json,
           bound_datasource_ids_json=EXCLUDED.bound_datasource_ids_json,
           bound_kb_ids_json=EXCLUDED.bound_kb_ids_json,
           is_enabled=TRUE,
           updated_at=NOW()`,
        [id, VAST_HR_PROJECT_ID, name, desc, apiKey, JSON.stringify(modes), JSON.stringify(dsIds), JSON.stringify(kbIds), hrAdminUserId],
      );
    }

    await pool.query(
      `INSERT INTO public.ng_models (id, project_id, name, provider, category, model_name, api_base, api_key, is_default, is_enabled)
       VALUES ('mdl_hr_dsh_local', $1, 'DSH 语义确定性推理引擎', 'local-dsh', 'llm', 'dsh-planner-v1', 'local://dsh', '', TRUE, TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [VAST_HR_PROJECT_ID],
    );

    await pool.query(
      `INSERT INTO public.ng_agent_settings (project_id, system_rules, output_format, preset_questions_json, default_llm_model_id)
       VALUES ($1,$2,$3,$4::jsonb,'mdl_hr_dsh_local')
       ON CONFLICT (project_id) DO UPDATE SET
         system_rules=EXCLUDED.system_rules,
         preset_questions_json=EXCLUDED.preset_questions_json,
         updated_at=NOW()`,
      [
        VAST_HR_PROJECT_ID,
        '你是瀚海数据股份有限公司（VastDB Tech）人力资源智能助手。所有花名册与薪酬查询严格遵循脱敏与零越权（Zero-IDOR）守卫；涉及转正、调岗、调薪与证明签发必须通过待审批队列经 HRBP 人工核准生效。',
        '先给出明确结论，再列出考勤/编制数据或人事制度页码依据。',
        JSON.stringify([
          '统计各部门在岗人数、编制预算与编制执行率',
          '查询周明2026年12月南京出差驻场考勤记录',
          '驻场出差满7天有什么补贴标准？',
          '员工离职权限如何回收？',
        ]),
      ],
    );

    // 13. Seed Realistic Change Requests, Audit Logs, Recruiting Openings & Verified Certificate (idempotent)
    const probationEmp = EMPLOYEES.find((e) => e.status === 'probation');
    await pool.query(
      `INSERT INTO public.hr_change_requests
         (id, project_id, request_type, title, target_emp_no, target_emp_name, requester_id, requester_name, source, reason, before_snapshot, payload_json, status)
       VALUES
         ('hreq_vast_cert_zhouming', $1, 'employment_cert', '在职证明申请 · 周明', 'VD0215', '周明', 'usr_zhouming', '周明', 'employee_portal',
          '苏移核心机房长期驻场出入证办理需提供原厂在职证明。',
          '{"emp_no":"VD0215","full_name":"周明","dept_name":"华东事业部","job_title":"华东首席驻场 DBA（苏移专项组）","job_level":"P7","status":"在职"}'::jsonb,
          '{"purpose":"客户机房驻场准入证明","include_salary":false}'::jsonb, 'pending'),
         ('hreq_vast_probation_01', $1, 'confirm_probation', $2, $3, $4, 'usr_wangmin', '王敏', 'hr_web',
          '试用期阶段交付表现良好，直属主管建议按期转正。',
          $5::jsonb,
          '{"new_status":"在职"}'::jsonb, 'pending')
       ON CONFLICT (id) DO NOTHING`,
      [
        VAST_HR_PROJECT_ID,
        `试用期转正 · ${probationEmp?.fullName || '新员工'}`,
        probationEmp?.workcode || 'VD0342',
        probationEmp?.fullName || '新员工',
        JSON.stringify({
          emp_no: probationEmp?.workcode || 'VD0342',
          full_name: probationEmp?.fullName || '新员工',
          dept_name: probationEmp?.department || '工具与生态部',
          job_title: probationEmp?.title || '工程师',
          job_level: probationEmp?.level || 'P6',
          status: '试用期',
        }),
      ],
    );

    await pool.query(
      `INSERT INTO public.hr_certificates
         (cert_no, verify_code, project_id, request_id, emp_no, full_name, dept_name, job_title, job_level, hire_date, id_card_masked, purpose, include_salary, salary_statement, company_name, issued_by)
       VALUES
         ('CERT-VD-2026-0215', 'VFY-VD9K-2026', $1, 'hreq_vast_cert_hist_01', 'VD0215', '周明', '华东事业部', '华东首席驻场 DBA（苏移专项组）', 'P7', '2021-04-06', '320106********5539', '苏移核心机房驻场准入备案', FALSE, '', '瀚海数据股份有限公司', '王敏 · 高级 HRBP 经理')
       ON CONFLICT (cert_no) DO NOTHING`,
      [VAST_HR_PROJECT_ID],
    );

    const openings = [
      ['job_vast_kernel_wal', 'DEPT_KERNEL', '高级存储与 WAL 复制引擎研发工程师', 'P7', '北京', 3, '38K–55K', '武建明', 'open', '精通 C/C++、PostgreSQL/VastDB 存储引擎、WAL 锁机制与高可用主备复制。'],
      ['job_vast_east_dba', 'DEPT_EAST', '华东金融/运营商资深驻场 DBA', 'P7', '南京', 2, '30K–42K', '林溪', 'open', '具备大型银行或运营商核心账务库调优、容灾演练与 7x24 SLA 应急保障经验。'],
      ['job_vast_eco_gm', 'DEPT_ECO', '国密驱动与异构迁移工具架构师', 'P7', '北京', 1, '32K–45K', '林曦', 'open', '熟悉 JDBC/ODBC 协议、国密 SM2/SM3/SM4 与 Oracle/DB2 语法兼容迁移工具链。'],
    ];
    for (const o of openings) {
      await pool.query(
        `INSERT INTO hr_biz.job_openings (id, dept_code, title, job_level, city, headcount, salary_range, hiring_manager, status, requirements)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (id) DO NOTHING`,
        o,
      );
    }

    await pool.query(
      `INSERT INTO public.hr_audit_logs
         (id, project_id, actor_id, actor_name, actor_role, action, target_type, target_id, summary, detail_json)
       VALUES
         ('haud_vast_init_01', $1, $2, '王敏 · 高级 HRBP 经理', 'hr_admin', 'workspace.init', 'workspace', $1,
          '初始化瀚海数据股份有限公司 HR 主库：10 个部门、64 名员工档案、企微考勤/南京驻场台账、薪酬个税、4 份全员人事制度与 HR 内部内控指引', '{}'::jsonb),
         ('haud_vast_offboard_zhaogang', $1, $2, '王敏 · 高级 HRBP 经理', 'hr_admin', 'employee.offboard', 'employee', 'VD0177',
          '办理原华南行业销售经理赵刚（VD0177）离职归档，实时回收 NeiGong-HR 及统一身份通道访问权限', '{"emp_no":"VD0177","username":"zhaogang"}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [VAST_HR_PROJECT_ID, hrAdminUserId],
    );

    const mcpUrl = `${baseUrl}/api/hr/mcp/v1`;
    return {
      projectId: VAST_HR_PROJECT_ID,
      datasourceId: VAST_HR_DATASOURCE_ID,
      mcpUrl,
      hrAdminUsername: 'wangmin',
      hrAdminWorkcode: 'VD0019',
      counts: {
        departments: allDepts.length,
        employees: EMPLOYEES.length,
        active_employees: activeEmps.length,
        daily_attendance_records: dailyRecords.length,
        knowledge_bases: HR_KNOWLEDGE_BASES.length,
        policy_documents: HR_POLICY_DOCS.length,
      },
    };
  } finally {
    await pool.end();
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  seedNeigongHr()
    .then((res) => {
      console.log(
        `[seed-neigong-hr] 瀚海数据 NeiGong-HR 初始化完成: project=${res.projectId}, hrAdmin=${res.hrAdminUsername}(${res.hrAdminWorkcode}), mcpUrl=${res.mcpUrl}`,
      );
      console.log('[seed-neigong-hr] 统计:', JSON.stringify(res.counts));
    })
    .catch((err) => {
      console.error('[seed-neigong-hr] 初始化失败:', err);
      process.exitCode = 1;
    });
}
