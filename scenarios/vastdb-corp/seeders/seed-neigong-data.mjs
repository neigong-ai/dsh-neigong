#!/usr/bin/env node
/**
 * 瀚海数据股份有限公司（VastDB Tech）NeiGong-Data 幂等数据初始化脚本。
 *
 * 功能：
 * 1. 初始化 NeiGong-Data 核心表结构（ensureCoreSchema），并构建经营分析数仓 vast_biz（4 张实表）：
 *    - vast_biz.sales_contracts（120 条合同，含真实 11 位客户联系人手机号用于列级脱敏）
 *    - vast_biz.delivery_projects（28 个交付项目，含苏移 VastDB G100 v2.6 核心账务库）
 *    - vast_biz.department_budgets（30 条 2026 财年部门预算，华东事业部差旅费 250万/216万/86.40%）
 *    - vast_biz.product_sla_incidents（18 条生产 SLA 故障，含苏移 P0 核心库崩溃关联真实 TAPD 缺陷 1139701375001077299）
 * 2. 注册全量 64 名员工账号（离职员工 is_active=false）、项目 proj_vastdb、成员角色、数据源、
 *    4 张表的 SQL 行级安全（RLS: department <- dept，管理员豁免，无 dept 触发 Fail-Closed）及手机号列脱敏。
 * 3. 写入 8 项业务指标、12 条业务词典、5 条消歧记忆、10 条精选 Vanna SQL 样例、5 份真实 OpenXML
 *    制度/台账文件（4 份 .docx + 1 份 .xlsx，经 PageIndex 真实解析落库与落盘），以及 MCP 发布组 vastdb-exec-bi。
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Pool, sha256Hex } from '../shared/pg.mjs';
import { COMPANY, DEPARTMENTS, EMPLOYEES, CUSTOMERS, findEmployeeByWorkcode } from '../shared/roster.mjs';
import { buildDocxBuffer, buildXlsxBuffer } from '../shared/docx-xlsx.mjs';
import {
  ensureCoreSchema,
  hashPassword,
  parseDocument,
  DEFAULT_STORAGE_DIR,
} from '../../../neigong-data/src/index.js';
import { persistDocumentFile } from '../../../neigong-data/src/engines/pageindex.js';

export const VAST_DATA_PROJECT_ID = 'proj_vastdb';
export const VAST_DATA_DATASOURCE_ID = 'ds_vastdb_biz_pg';
export const VAST_DATA_KB_ID = 'kb_vastdb_policies';
export const VAST_DATA_PUBLISH_GROUP_ID = 'pub_vastdb_exec_bi';
export const VAST_DATA_PUBLISH_GROUP_SLUG = 'vastdb-exec-bi';
export const VAST_DATA_PUBLISH_API_KEY = 'ngk_vastdb_exec_bi_2026';

const DEFAULT_DATABASE_URL =
  process.env.VAST_DATA_DATABASE_URL ||
  process.env.NEIGONG_DATA_DATABASE_URL ||
  process.env.NEIGONG_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@127.0.0.1:5432/vast_data';

const DEFAULT_BASE_URL =
  process.env.VAST_DATA_URL ||
  process.env.NEIGONG_DATA_URL ||
  'http://127.0.0.1:8094';

function parsePgUrl(rawUrl) {
  const u = new URL(rawUrl);
  return {
    host: u.hostname || '127.0.0.1',
    port: Number(u.port || 5432),
    database: decodeURIComponent((u.pathname || '/vast_data').replace(/^\//, '')),
    username: decodeURIComponent(u.username || 'postgres'),
    password: decodeURIComponent(u.password || ''),
  };
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function buildSalesContracts() {
  const deptOwners = {
    华东事业部: EMPLOYEES.filter((e) => e.department === '华东事业部' && e.status === 'active').map((e) => e.fullName),
    华北事业部: EMPLOYEES.filter((e) => e.department === '华北事业部' && e.status === 'active').map((e) => e.fullName),
    华南事业部: EMPLOYEES.filter((e) => e.department === '华南事业部' && e.status === 'active').map((e) => e.fullName),
    驻场交付与DBA部: EMPLOYEES.filter((e) => e.department === '驻场交付与DBA部' && e.status === 'active').map((e) => e.fullName),
  };

  const contractTypes = [
    { suffix: '01', label: '核心许可采购', mult: 1.45, marginRate: 0.68, status: '已终验', monthOffset: 0 },
    { suffix: '02', label: '集群扩容授权', mult: 1.10, marginRate: 0.66, status: '已终验', monthOffset: 4 },
    { suffix: '03', label: '容灾高可用建设', mult: 0.92, marginRate: 0.60, status: '已初验', monthOffset: 7 },
    { suffix: '04', label: '信创迁移二期', mult: 0.78, marginRate: 0.56, status: '交付中', monthOffset: 10 },
    { suffix: '05', label: '年度原厂驻场与白金维保', mult: 0.58, marginRate: 0.48, status: '已终验', monthOffset: 6, isDba: true },
  ];

  const rows = [];
  let seq = 1;

  CUSTOMERS.forEach((cust, cIdx) => {
    const baseAmtWan =
      cust.industry === '运营商'
        ? 420 + (cIdx % 4) * 55
        : cust.industry === '金融'
          ? 380 + (cIdx % 5) * 48
          : cust.industry === '能源电力'
            ? 340 + (cIdx % 3) * 42
            : 240 + (cIdx % 4) * 36;

    const primaryOwner = findEmployeeByWorkcode(cust.ownerWorkcode)?.fullName || deptOwners[cust.regionDept][0] || '林溪';

    contractTypes.forEach((ct, tIdx) => {
      const dept = ct.isDba ? '驻场交付与DBA部' : cust.regionDept;
      const ownersPool = deptOwners[dept] || [primaryOwner];
      const ownerName = tIdx === 0 && !ct.isDba ? primaryOwner : ownersPool[(cIdx + tIdx) % ownersPool.length];

      const amountWan = round2(baseAmtWan * ct.mult + ((cIdx * 13 + tIdx * 7) % 19) * 3.5);
      // Status variation to keep realistic mix of 已终验 / 已初验 / 交付中 / 待验收
      let status = ct.status;
      if (tIdx === 3 && cIdx % 3 === 0) status = '待验收';
      if (tIdx === 2 && cIdx % 4 === 0) status = '已终验';

      let confirmedWan = 0;
      if (status === '已终验') confirmedWan = amountWan;
      else if (status === '已初验') confirmedWan = round2(amountWan * 0.7);
      else confirmedWan = 0;

      const marginWan = round2(confirmedWan * ct.marginRate);

      const year = tIdx === 0 && cIdx % 2 === 0 ? 2025 : 2026;
      const monthNum = ((cIdx + ct.monthOffset) % 12) + 1;
      const dayNum = 5 + ((cIdx * 3 + tIdx * 5) % 22);
      const signedDate = `${year}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;

      const contractNo = `HT-${year}-${String(seq).padStart(4, '0')}`;
      seq += 1;

      rows.push({
        contract_no: contractNo,
        customer_name: cust.legalName,
        customer_short: cust.shortName,
        department: dept,
        owner_name: ownerName,
        customer_contact_name: cust.contactName,
        customer_contact_phone: cust.contactPhone,
        contract_amount_wan: amountWan,
        confirmed_revenue_wan: confirmedWan,
        gross_margin_wan: marginWan,
        status,
        signed_date: signedDate,
      });
    });
  });

  return rows;
}

function buildDeliveryProjects() {
  const dbaNames = [
    '周明',
    ...EMPLOYEES.filter((e) => e.department === '驻场交付与DBA部' && e.status === 'active').map((e) => e.fullName),
  ];

  const projects = CUSTOMERS.map((cust, idx) => {
    const isSuyi = cust.code === 'CUST_JSMCC';
    const slaLevel = cust.slaTier.startsWith('白金')
      ? '白金级'
      : cust.slaTier.startsWith('金牌')
        ? '金牌级'
        : '标准级';
    const stagePool = ['上线稳定期', '上线稳定期', '灰度割接', '性能压测', '联调交付'];
    const stage = isSuyi ? '上线稳定期' : stagePool[idx % stagePool.length];
    const health = isSuyi
      ? '红色预警'
      : idx % 7 === 2
        ? '黄色关注'
        : '绿色健康';
    const month = String((idx % 11) + 1).padStart(2, '0');
    const day = String(8 + (idx % 18)).padStart(2, '0');

    return {
      project_code: isSuyi ? 'PRJ-JSMCC-2026-01' : `PRJ-${cust.code.replace('CUST_', '')}-2026`,
      project_name: isSuyi
        ? '苏移 VastDB G100 v2.6 核心账务库国产化替换项目'
        : `${cust.shortName} VastDB G100 ${cust.industry}核心库交付项目`,
      customer_short: cust.shortName,
      customer_name: cust.legalName,
      department: cust.regionDept,
      dba_lead: isSuyi ? '周明' : dbaNames[(idx + 1) % dbaNames.length],
      db_version: isSuyi ? 'VastDB G100 v2.6' : cust.dbVersion,
      sla_level: slaLevel,
      stage,
      health_status: health,
      go_live_date: isSuyi ? '2026-11-18' : `2026-${month}-${day}`,
    };
  });

  // Add 4 flagship DBA cross-region upgrade/HA projects -> total 28 rows
  const extraProjects = [
    {
      project_code: 'PRJ-DBA-JSMCC-DR',
      project_name: '苏移两地三中心同城双活灾备集群扩容项目',
      customer_short: '苏移',
      customer_name: '中国移动通信集团江苏有限公司',
      department: '驻场交付与DBA部',
      dba_lead: '周明',
      db_version: 'VastDB G100 v2.6',
      sla_level: '白金级',
      stage: '灰度割接',
      health_status: '黄色关注',
      go_live_date: '2026-12-28',
    },
    {
      project_code: 'PRJ-DBA-SGCC-HA',
      project_name: '华北国网调度自动化库主备零丢失高可用改造',
      customer_short: '华北国网',
      customer_name: '国家电网有限公司华北分部',
      department: '驻场交付与DBA部',
      dba_lead: dbaNames[1] || '周明',
      db_version: 'VastDB G100 v2.2.10',
      sla_level: '白金级',
      stage: '上线稳定期',
      health_status: '绿色健康',
      go_live_date: '2026-09-22',
    },
    {
      project_code: 'PRJ-DBA-CMB-MIG',
      project_name: '招行卡中心积分与账单流水异构库平滑迁移工程',
      customer_short: '招行卡中心',
      customer_name: '招商银行股份有限公司信用卡中心',
      department: '驻场交付与DBA部',
      dba_lead: dbaNames[2] || '周明',
      db_version: 'VastDB G100 v2.2.10',
      sla_level: '白金级',
      stage: '性能压测',
      health_status: '绿色健康',
      go_live_date: '2026-12-20',
    },
    {
      project_code: 'PRJ-DBA-SPDB-SM',
      project_name: '浦发银行核心前置库国密 SM4 透明加密升级项目',
      customer_short: '浦发银行',
      customer_name: '上海浦东发展银行股份有限公司',
      department: '驻场交付与DBA部',
      dba_lead: dbaNames[3] || '周明',
      db_version: 'VastDB G100 v2.3.0-rc1',
      sla_level: '白金级',
      stage: '联调交付',
      health_status: '绿色健康',
      go_live_date: '2026-12-30',
    },
  ];

  return [...projects, ...extraProjects];
}

function buildDepartmentBudgets() {
  // Exact travel figures aligned with Finance ERP (华东事业部 250万 / 216万 / 86.40% > 85% alert threshold)
  const travelUsageMap = {
    华东事业部: { used: 216.0, pct: 86.4 },
    华北事业部: { used: 158.4, pct: 72.0 },
    华南事业部: { used: 122.4, pct: 68.0 },
    驻场交付与DBA部: { used: 176.4, pct: 84.0 },
    数据库内核部: { used: 102.4, pct: 64.0 },
    工具与生态部: { used: 68.2, pct: 62.0 },
    质量与测试部: { used: 52.2, pct: 58.0 },
    总经办: { used: 62.9, pct: 74.0 },
    财务管理部: { used: 22.8, pct: 57.0 },
    人力行政部: { used: 20.65, pct: 59.0 },
  };

  const rows = [];
  DEPARTMENTS.forEach((d, idx) => {
    const tv = travelUsageMap[d.name] || { used: round2(d.travelBudgetWan * 0.65), pct: 65.0 };
    rows.push({
      fiscal_year: 2026,
      department: d.name,
      category: '差旅费',
      budget_wan: round2(d.travelBudgetWan),
      used_wan: round2(tv.used),
      usage_pct: round2(tv.pct),
      alert_threshold_pct: 85.0,
    });

    const entertainBudget = round2(d.travelBudgetWan * 0.45);
    const entertainRate = d.name === '华东事业部' ? 0.81 : 0.62 + (idx % 4) * 0.04;
    const entertainUsed = round2(entertainBudget * entertainRate);
    rows.push({
      fiscal_year: 2026,
      department: d.name,
      category: '业务招待费',
      budget_wan: entertainBudget,
      used_wan: entertainUsed,
      usage_pct: round2((entertainUsed / entertainBudget) * 100),
      alert_threshold_pct: 85.0,
    });

    const opsBudget = round2(d.annualBudgetWan - d.travelBudgetWan - entertainBudget);
    const opsRate = 0.71 + (idx % 5) * 0.03;
    const opsUsed = round2(opsBudget * opsRate);
    rows.push({
      fiscal_year: 2026,
      department: d.name,
      category: '部门运营与项目经费',
      budget_wan: opsBudget,
      used_wan: opsUsed,
      usage_pct: round2((opsUsed / opsBudget) * 100),
      alert_threshold_pct: 90.0,
    });
  });

  return rows;
}

function buildSlaIncidents() {
  const byCode = new Map(CUSTOMERS.map((c) => [c.code, c]));
  const items = [
    {
      incident_no: 'INC-2026-1201',
      cust: byCode.get('CUST_JSMCC'),
      department: '华东事业部',
      severity: 'P0',
      title: '苏移核心库 VastDB G100 向量索引相关子查询与关联查询并发触发进程崩溃',
      tapd_bug_id: '1139701375001077299',
      status: '处理中',
      reported_at: '2026-12-18T02:15:00+08:00',
      sla_deadline_hours: 12,
    },
    {
      incident_no: 'INC-2026-1198',
      cust: byCode.get('CUST_JSBANK'),
      department: '华东事业部',
      severity: 'P1',
      title: '江苏银行信贷库向量索引查询执行计划偏差导致检索性能异常',
      tapd_bug_id: '1139701375001077293',
      status: '处理中',
      reported_at: '2026-12-14T14:30:00+08:00',
      sla_deadline_hours: 24,
    },
    {
      incident_no: 'INC-2026-1194',
      cust: byCode.get('CUST_SHBANK'),
      department: '华东事业部',
      severity: 'P1',
      title: '浦发银行 ARM64 国产化集群同参数配置下 QPS 低于 x86 基准集群',
      tapd_bug_id: '1139701375001056947',
      status: '已关闭',
      reported_at: '2026-12-09T10:12:00+08:00',
      sla_deadline_hours: 24,
    },
    {
      incident_no: 'INC-2026-1189',
      cust: byCode.get('CUST_NJGRID'),
      department: '华东事业部',
      severity: 'P0',
      title: '江苏电力用电采集库热点索引页分裂导致 Checkpoint 刷盘延迟告警',
      tapd_bug_id: '1139701375001088874',
      status: '已关闭',
      reported_at: '2026-11-27T21:40:00+08:00',
      sla_deadline_hours: 12,
    },
    {
      incident_no: 'INC-2026-1183',
      cust: byCode.get('CUST_ZJGOV'),
      department: '华东事业部',
      severity: 'P2',
      title: '浙数局政务云集群监控指标采集 Agent 内存占用缓慢增长',
      tapd_bug_id: '1139701375001088815',
      status: '已关闭',
      reported_at: '2026-11-19T16:05:00+08:00',
      sla_deadline_hours: 48,
    },
    {
      incident_no: 'INC-2026-1176',
      cust: byCode.get('CUST_HZBANK'),
      department: '华东事业部',
      severity: 'P2',
      title: '杭银报表备库逻辑订阅槽位积压触发空间告警',
      tapd_bug_id: '1139701375001088760',
      status: '已关闭',
      reported_at: '2026-11-08T09:20:00+08:00',
      sla_deadline_hours: 48,
    },
    {
      incident_no: 'INC-2026-1200',
      cust: byCode.get('CUST_SGCC_N'),
      department: '华北事业部',
      severity: 'P1',
      title: '华北国网调度库批量历史分区归档期间只读备库延迟达到 45 秒',
      tapd_bug_id: '1139701375001089004',
      status: '处理中',
      reported_at: '2026-12-16T08:50:00+08:00',
      sla_deadline_hours: 24,
    },
    {
      incident_no: 'INC-2026-1192',
      cust: byCode.get('CUST_CCB_BJ'),
      department: '华北事业部',
      severity: 'P0',
      title: '建行北分压力测试环境多节点分布式事务两阶段提交状态残留',
      tapd_bug_id: '1139701375001088908',
      status: '已修复待回归',
      reported_at: '2026-12-06T19:15:00+08:00',
      sla_deadline_hours: 12,
    },
    {
      incident_no: 'INC-2026-1186',
      cust: byCode.get('CUST_BJMCC'),
      department: '华北事业部',
      severity: 'P1',
      title: '京移话单汇聚库大表 VACUUM FREEZE 引发 IO 尖峰',
      tapd_bug_id: '1139701375001088842',
      status: '已关闭',
      reported_at: '2026-11-23T03:30:00+08:00',
      sla_deadline_hours: 24,
    },
    {
      incident_no: 'INC-2026-1180',
      cust: byCode.get('CUST_CNC_HQ'),
      department: '华北事业部',
      severity: 'P2',
      title: '联通研究院兼容层 Oracle 存储过程游标隐式类型转换报错',
      tapd_bug_id: '1139701375001088799',
      status: '已关闭',
      reported_at: '2026-11-14T11:45:00+08:00',
      sla_deadline_hours: 48,
    },
    {
      incident_no: 'INC-2026-1172',
      cust: byCode.get('CUST_TJPORT'),
      department: '华北事业部',
      severity: 'P2',
      title: '天津港集装箱调度库逻辑备份脚本在跨月边界退出码异常',
      tapd_bug_id: '1139701375001088731',
      status: '已关闭',
      reported_at: '2026-10-29T15:10:00+08:00',
      sla_deadline_hours: 48,
    },
    {
      incident_no: 'INC-2026-1197',
      cust: byCode.get('CUST_CMB_SZ'),
      department: '华南事业部',
      severity: 'P1',
      title: '招行卡中心账单生成窗口并行哈希连接内存估算偏差触发落盘',
      tapd_bug_id: '1139701375001088955',
      status: '已修复待回归',
      reported_at: '2026-12-13T01:25:00+08:00',
      sla_deadline_hours: 24,
    },
    {
      incident_no: 'INC-2026-1191',
      cust: byCode.get('CUST_GDMCC'),
      department: '华南事业部',
      severity: 'P1',
      title: '粤移核心计费备库只读查询与主库 WAL 回放发生锁冲突中断',
      tapd_bug_id: '1139701375001088897',
      status: '已关闭',
      reported_at: '2026-12-03T17:00:00+08:00',
      sla_deadline_hours: 24,
    },
    {
      incident_no: 'INC-2026-1182',
      cust: byCode.get('CUST_CSG'),
      department: '华南事业部',
      severity: 'P2',
      title: '南网数研院时序分区自动清理任务在节假日跳过执行',
      tapd_bug_id: '1139701375001088811',
      status: '已关闭',
      reported_at: '2026-11-17T13:20:00+08:00',
      sla_deadline_hours: 48,
    },
    {
      incident_no: 'INC-2026-1175',
      cust: byCode.get('CUST_GDGOV'),
      department: '华南事业部',
      severity: 'P2',
      title: '粤政数共享交换平台 JDBC 驱动批量写入时间戳时区偏移',
      tapd_bug_id: '1139701375001088749',
      status: '已关闭',
      reported_at: '2026-11-04T10:05:00+08:00',
      sla_deadline_hours: 48,
    },
    {
      incident_no: 'INC-2026-1199',
      cust: byCode.get('CUST_JSMCC'),
      department: '驻场交付与DBA部',
      severity: 'P1',
      title: '苏移同城双活灾备演练阶段物理复制槽位重连耗时超预期',
      tapd_bug_id: '1139701375001088988',
      status: '处理中',
      reported_at: '2026-12-15T22:10:00+08:00',
      sla_deadline_hours: 24,
    },
    {
      incident_no: 'INC-2026-1188',
      cust: byCode.get('CUST_SHPORT'),
      department: '驻场交付与DBA部',
      severity: 'P2',
      title: '上港集团驻场巡检发现归档日志目录压缩策略未开启',
      tapd_bug_id: '1139701375001088860',
      status: '已关闭',
      reported_at: '2026-11-26T16:40:00+08:00',
      sla_deadline_hours: 48,
    },
    {
      incident_no: 'INC-2026-1179',
      cust: byCode.get('CUST_FJBANK'),
      department: '驻场交付与DBA部',
      severity: 'P2',
      title: '兴业数金异构数据比对工具大字段 LOB 校验速率偏低',
      tapd_bug_id: '1139701375001088785',
      status: '已关闭',
      reported_at: '2026-11-11T14:15:00+08:00',
      sla_deadline_hours: 48,
    },
  ];

  return items.map((it) => ({
    incident_no: it.incident_no,
    customer_short: it.cust.shortName,
    customer_name: it.cust.legalName,
    department: it.department,
    severity: it.severity,
    title: it.title,
    tapd_bug_id: it.tapd_bug_id,
    status: it.status,
    reported_at: it.reported_at,
    sla_deadline_hours: it.sla_deadline_hours,
  }));
}

function buildKnowledgeDocuments(budgets) {
  const travel2026Buf = buildDocxBuffer({
    title: '瀚海数据股份有限公司 2026 年度差旅与招待费报销管理办法（v3.2）',
    docNo: 'VD-FIN-2026-032',
    effectiveDate: '2026-01-01',
    sections: [
      {
        heading: '第一章 总则与版本效力声明',
        paragraphs: [
          '第一条 为规范瀚海数据股份有限公司（VastDB Tech）全员因公出差、客户驻场交付及商务招待费用报销流程，强化预算过程管控，特制定本办法（v3.2 现行有效版）。',
          '第二条 本办法自 2026 年 1 月 1 日起正式执行。原《2024年度差旅管理办法》（文件编号 VD-FIN-2024-011）自 2026 年 1 月 1 日起全面废止，旧版住宿上限及审批规则一律不再适用。',
          '第三条 费用报销须严格坚持“事前申请、据实报销、票据合规、预算受控”原则，所有出差申请须与企业微信/OA 考勤记录或驻场工单相互印证。',
        ],
      },
      {
        heading: '第二章 城市分级与差旅住宿费用标准',
        paragraphs: [
          '第四条 一线城市（北京、上海、深圳、广州）：普通员工（P4–P8）住宿费报销上限为 650 元/晚；部门经理及大区负责人（M1–M4）上限为 850 元/晚；高级副总裁及以上（M5）上限为 1,100 元/晚。',
          '第五条 新一线城市（南京、杭州、苏州、成都、武汉、西安、重庆、天津、青岛、长沙、宁波、郑州、合肥、福州）：普通员工（P4–P8）住宿费报销上限由旧版 450 元/晚上调至 550 元/晚；部门经理及大区负责人（M1–M4）上限为 700 元/晚。例如南京驻场或出差住宿标准上限为 550 元/晚。',
          '第六条 其他二三线及地市级城市：普通员工住宿费上限为 420 元/晚，经理级上限为 550 元/晚。',
          '第七条 住宿费须提供增值税电子普通发票或专用发票及酒店水单。若在客户重大割接保障、展会旺季期间确需超标入住，须提前在财务费控系统勾选“超标特批”并经大区总经理审批通过后方可报销；未经特批的超标部分由个人承担。',
        ],
      },
      {
        heading: '第三章 交通工具与驻场出差补贴标准',
        paragraphs: [
          '第八条 城际交通：单程高铁运行时间 4 小时（含）以内的目的地（如上海—南京、北京—天津、广州—深圳）优先选择高铁二等座；超过 4 小时可预订经济舱机票。',
          '第九条 驻场与出差补贴：因公出差享有 80 元/天 餐饮及市内交通包干补贴；原厂 DBA 及交付工程师连续在客户现场驻场满 7 天（含）以上的，额外享有 120 元/天 驻场专项津贴（按企业微信驻场打卡天数核发）。',
          '第十条 商务招待费须事前关联具体客户及商机/项目编号，人均标准不超过 260 元（白金级政企大客户核心评审会议不超过 350 元），须附消费明细小票与参会人员清单。',
        ],
      },
      {
        heading: '第四章 预算预警红线（85%）与分级审批流程',
        paragraphs: [
          '第十一条 部门差旅预算实行刚性红线监控。当某一部门年度差旅预算使用率达到或超过 85% 时，系统立即触发“差旅预算预警红线”。',
          '第十二条 触发 85% 预警红线后，该部门后续提交的每一笔差旅及招待报销单，无论金额大小，均须在直属主管初审之外强制增加“大区总经理/部门一级负责人加签”及“财务管理部 BP 复核”两个审批节点，确认项目交付必要性与预算调剂方案后方可进入出纳打款流程。',
          '第十三条 常规报销（预算使用率低于 85% 且未超标）：5,000 元以下由直属主管与费用会计二级审批；5,000 元（含）以上须加签大区总经理。财务每周五统一批付打款。',
        ],
      },
    ],
  });

  const travel2024DeprecatedBuf = buildDocxBuffer({
    title: '【已废止 · 2026-01-01起失效】2024 年度差旅管理办法',
    docNo: 'VD-FIN-2024-011（已废止）',
    effectiveDate: '2024-01-01 至 2025-12-31（已失效）',
    sections: [
      {
        heading: '废止声明（重要提示）',
        paragraphs: [
          '【已废止 · 2026-01-01起失效】本制度已由《2026年度差旅与招待费报销管理办法-v3.2》（文件编号 VD-FIN-2026-032）正式替代，仅作为历史财务审计归档查阅，2026 年度报销严禁引用本文件标准。',
        ],
      },
      {
        heading: '原 2024 版住宿标准（历史归档，已失效）',
        paragraphs: [
          '原标准（已失效）：一线城市（北京、上海、深圳、广州）普通员工住宿上限 580 元/晚；新一线及省会城市（含南京、杭州、苏州等）普通员工住宿上限 450 元/晚；其他城市 350 元/晚。',
          '原标准（已失效）：部门差旅预算预警线原为 90%，2026 年起已收紧为 85% 并须大区总经理加签。',
        ],
      },
    ],
  });

  const opsKpi2026Buf = buildDocxBuffer({
    title: '瀚海数据股份有限公司 2026 年度经营数据口径与大区考核规则',
    docNo: 'VD-OPS-2026-008',
    effectiveDate: '2026-01-01',
    sections: [
      {
        heading: '第一章 营收与合同核心统计口径',
        paragraphs: [
          '第一条 合同签约额（contract_amount_wan）：以用印归档且在财务 ERP 完成立项登记的含税合同总金额为准，计量单位为万元（人民币）。',
          '第二条 已确认营收（confirmed_revenue_wan）：严格遵循企业会计准则与交付里程碑确认：状态为“已终验”的合同按合同额 100% 确认当期营收；状态为“已初验”的合同按 70% 确认营收；处于“交付中”或“待验收”的合同不计入已确认营收（确认额为 0）。',
          '第三条 综合毛利率：计算公式为 累计毛利额 / 累计已确认营收 × 100%。VastDB G100 软件许可合同毛利率考核基准不低于 65%，整体综合毛利率不低于 55%。',
        ],
      },
      {
        heading: '第二章 大区经营权限隔离与数据安全规范',
        paragraphs: [
          '第四条 华东事业部、华北事业部、华南事业部与驻场交付与DBA部实行独立经营核算与行级数据隔离（RLS）：大区负责人及销售/交付人员仅可查阅本事业部合同、交付项目、预算与 SLA 故障明细；总经办高管（如高级副总裁张瀚）及财务管理部 BP（如苏晴）具备全公司跨大区聚合与穿透分析权限。',
          '第五条 客户联系人手机号（customer_contact_phone）属于商业敏感字段，在所有智能问数与报表导出通道中强制启用手机号中间四位掩码脱敏（如 139****2011）。',
        ],
      },
      {
        heading: '第三章 政企大客户简称与财务全称映射规范',
        paragraphs: [
          '第六条 为统一跨系统（OA、TAPD、财务 ERP、问数平台）客户标识，常用大客户简称对照如下：苏移 = 中国移动通信集团江苏有限公司（部分口语亦称江苏省移动通信有限公司）；苏行 = 江苏银行股份有限公司；浦发 = 上海浦东发展银行股份有限公司；杭银 = 杭州银行股份有限公司；浙银 = 浙江民泰商业银行股份有限公司（浙江区域城商行专项口径）；华北国网 = 国家电网有限公司华北分部；建行北分 = 中国建设银行股份有限公司北京市分行；京移 = 中国移动通信集团北京有限公司；粤移 = 中国移动通信集团广东有限公司。',
          '第七条 应收账款账龄超过 90 天即纳入大区重点催收清单，大区总经理须在月度经营例会上逐项汇报回款计划与用印/验收卡点。',
        ],
      },
    ],
  });

  const slaSpecBuf = buildDocxBuffer({
    title: 'VastDB G100 政企大客户 SLA 分级与生产故障定级规范',
    docNo: 'VD-SRV-2026-015',
    effectiveDate: '2026-01-01',
    sections: [
      {
        heading: '第一章 政企客户 SLA 服务等级矩阵',
        paragraphs: [
          '第一条 白金级 SLA（7×24 全天候原厂保障）：面向运营商核心账务/计费、国有大行与股份制银行核心账务、省级电网调度等最高关键业务客户（如苏移、江苏银行、浦发银行、华北国网、建行北分、招行卡中心、粤移）。白金 SLA 承诺：常规告警 4 小时内原厂响应、12 小时内完成修复闭环；涉及 P0 阻断级生产事故时，须在 15 分钟内拉通数据库内核研发团队建群响应，2 小时内恢复生产业务或提供应急规避方案，12 小时内完成根因修复补丁验证。',
          '第二条 金牌级 SLA（5×12 原厂保障）：面向政务云、港口交通及区域金融客户（如浙数局、上港集团、杭银、天津港、鲁数局、深政数）。承诺 P0 故障 30 分钟响应、4 小时恢复、24 小时内修复闭环。',
          '第三条 标准级 SLA（5×8 工作日保障）：面向一般性行业及非核心外围系统客户。承诺 P0 故障 1 小时响应、48 小时内提供补丁或版本升级方案。',
        ],
      },
      {
        heading: '第二章 生产故障定级标准（P0 / P1 / P2）',
        paragraphs: [
          '第四条 P0 级（阻断级生产事故）：生产主库异常宕机、核心账务交易阻塞、WAL 写锁死锁导致主备同步中断、数据损坏或主备切换失败。须在 15 分钟内拉通数据库内核部对应模块主程（如存储与复制引擎主程武建明）并在 TAPD 缺陷系统创建 P0 缺陷单全程跟踪。',
          '第五条 P1 级（严重级故障）：核心业务出现持续慢查询抖动（P99 > 500ms）、只读备库回放延迟超过 5 分钟、国密驱动握手偶发超时或批量作业失败，但不影响主库基本可用性。SLA 修复时限 24 小时。',
          '第六条 P2 级（一般级问题）：监控 Agent 内存缓慢上涨、外围备份或迁移工具异常、非核心报表视图报错等。SLA 修复时限 48 小时。',
        ],
      },
      {
        heading: '第三章 TAPD 四段式根因复盘与升级闭环机制',
        paragraphs: [
          '第七条 所有 P0 及 P1 级生产故障在关闭 TAPD 缺陷单前，内核研发处理人必须按公司规范提交“四段式复盘评论”，完整包含：（1）问题原因；（2）解决思路；（3）影响模块；（4）回归注意。缺少任意一段的缺陷单不得流转为已关闭状态。',
          '第八条 升级路径：现场驻场 DBA（如苏移专项组周明）发现 P0 故障后 5 分钟内上报大区交付负责人与 TAPD 缺陷池；15 分钟内内核部主程接入定位；若 2 小时仍未恢复业务，自动升级至高级副总裁（经营与交付）张瀚统筹跨部门应急保障。',
        ],
      },
    ],
  });

  const budgetRows = [
    ['部门', '费用科目', '2026年度预算(万)', '已执行金额(万)', '预算使用率(%)', '预警红线(%)', '当前预警状态'],
    ...budgets
      .filter((b) => b.category === '差旅费')
      .map((b) => [
        b.department,
        b.category,
        b.budget_wan,
        b.used_wan,
        b.usage_pct,
        b.alert_threshold_pct,
        b.usage_pct >= b.alert_threshold_pct ? '已超85%红线（需大区总加签）' : '正常受控',
      ]),
  ];

  const arRows = [
    ['客户简称', '客户财务全称', '归属事业部', 'Q4合同总额(万)', '已开票金额(万)', '已回款金额(万)', '应收账款余额(万)', '账龄(天)', '风险评级'],
    ['苏移', '中国移动通信集团江苏有限公司', '华东事业部', 1980.5, 1650.0, 1280.0, 370.0, 42, '正常（待P0复盘闭环）'],
    ['江苏银行', '江苏银行股份有限公司', '华东事业部', 1620.0, 1480.0, 1320.0, 160.0, 28, '正常'],
    ['浦发银行', '上海浦东发展银行股份有限公司', '华东事业部', 1740.0, 1510.0, 1180.0, 330.0, 65, '关注'],
    ['华北国网', '国家电网有限公司华北分部', '华北事业部', 1590.0, 1390.0, 1120.0, 270.0, 51, '正常'],
    ['建行北分', '中国建设银行股份有限公司北京市分行', '华北事业部', 1680.0, 1420.0, 1050.0, 370.0, 96, '超90天催收'],
    ['招行卡中心', '招商银行股份有限公司信用卡中心', '华南事业部', 1540.0, 1360.0, 1210.0, 150.0, 33, '正常'],
    ['粤移', '中国移动通信集团广东有限公司', '华南事业部', 1860.0, 1580.0, 1390.0, 190.0, 39, '正常'],
  ];

  const q4XlsxBuf = buildXlsxBuffer([
    { name: '2026部门差旅预算执行基准', rows: budgetRows },
    { name: '2026Q4政企大客户应收对账', rows: arRows },
  ]);

  return [
    {
      id: 'doc_vastdb_travel_2026',
      filename: '2026年度差旅与招待费报销管理办法-v3.2.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: travel2026Buf,
    },
    {
      id: 'doc_vastdb_travel_2024_deprecated',
      filename: '2024年度差旅管理办法-已废止.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: travel2024DeprecatedBuf,
    },
    {
      id: 'doc_vastdb_ops_kpi_2026',
      filename: '2026年度经营数据口径与大区考核规则.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: opsKpi2026Buf,
    },
    {
      id: 'doc_vastdb_sla_spec',
      filename: 'VastDB-G100-政企大客户SLA分级与故障定级规范.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: slaSpecBuf,
    },
    {
      id: 'doc_vastdb_q4_budget_ar',
      filename: '2026年Q4预算执行与应收账款对账基准表.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: q4XlsxBuf,
    },
  ];
}

export async function seedNeigongData(options = {}) {
  const opts = typeof options === 'string' ? { databaseUrl: options } : (options || {});
  const databaseUrl = opts.databaseUrl || DEFAULT_DATABASE_URL;
  const bizDatabaseUrl = opts.bizDatabaseUrl || databaseUrl;
  const baseUrl = String(opts.baseUrl || opts.dataServerUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const storageDir = opts.uploadsDir || opts.storageDir || process.env.NEIGONG_STORAGE_DIR || DEFAULT_STORAGE_DIR;
  const adminPassword = opts.adminPassword || COMPANY.adminPassword;

  fs.mkdirSync(storageDir, { recursive: true });

  const pool = new Pool({ connectionString: databaseUrl });
  const bizPool = bizDatabaseUrl === databaseUrl ? pool : new Pool({ connectionString: bizDatabaseUrl });

  try {
    // 1. Ensure NeiGong-Data core schema & migrations
    await ensureCoreSchema(pool);

    // 2. Build & seed vast_biz analytical warehouse (4 real tables)
    await bizPool.query(`
      CREATE SCHEMA IF NOT EXISTS vast_biz;

      CREATE TABLE IF NOT EXISTS vast_biz.sales_contracts (
        contract_no TEXT PRIMARY KEY,
        customer_name TEXT NOT NULL,
        customer_short TEXT NOT NULL,
        department TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        customer_contact_name TEXT NOT NULL,
        customer_contact_phone TEXT NOT NULL,
        contract_amount_wan NUMERIC(12, 2) NOT NULL,
        confirmed_revenue_wan NUMERIC(12, 2) NOT NULL,
        gross_margin_wan NUMERIC(12, 2) NOT NULL,
        status TEXT NOT NULL,
        signed_date DATE NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vast_biz.delivery_projects (
        project_code TEXT PRIMARY KEY,
        project_name TEXT NOT NULL,
        customer_short TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        department TEXT NOT NULL,
        dba_lead TEXT NOT NULL,
        db_version TEXT NOT NULL,
        sla_level TEXT NOT NULL,
        stage TEXT NOT NULL,
        health_status TEXT NOT NULL,
        go_live_date DATE NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vast_biz.department_budgets (
        fiscal_year INTEGER NOT NULL,
        department TEXT NOT NULL,
        category TEXT NOT NULL,
        budget_wan NUMERIC(12, 2) NOT NULL,
        used_wan NUMERIC(12, 2) NOT NULL,
        usage_pct NUMERIC(6, 2) NOT NULL,
        alert_threshold_pct NUMERIC(6, 2) NOT NULL DEFAULT 85.00,
        PRIMARY KEY (fiscal_year, department, category)
      );

      CREATE TABLE IF NOT EXISTS vast_biz.product_sla_incidents (
        incident_no TEXT PRIMARY KEY,
        customer_short TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        department TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        tapd_bug_id TEXT NOT NULL,
        status TEXT NOT NULL,
        reported_at TIMESTAMPTZ NOT NULL,
        sla_deadline_hours INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_vast_contracts_dept ON vast_biz.sales_contracts(department);
      CREATE INDEX IF NOT EXISTS ix_vast_contracts_cust ON vast_biz.sales_contracts(customer_short);
      CREATE INDEX IF NOT EXISTS ix_vast_projects_dept ON vast_biz.delivery_projects(department);
      CREATE INDEX IF NOT EXISTS ix_vast_budgets_dept ON vast_biz.department_budgets(department);
      CREATE INDEX IF NOT EXISTS ix_vast_incidents_dept ON vast_biz.product_sla_incidents(department);
      CREATE INDEX IF NOT EXISTS ix_vast_incidents_cust ON vast_biz.product_sla_incidents(customer_short);
    `);

    const contracts = buildSalesContracts();
    for (const c of contracts) {
      await bizPool.query(
        `INSERT INTO vast_biz.sales_contracts
           (contract_no, customer_name, customer_short, department, owner_name, customer_contact_name, customer_contact_phone, contract_amount_wan, confirmed_revenue_wan, gross_margin_wan, status, signed_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (contract_no) DO UPDATE SET
           customer_name=EXCLUDED.customer_name,
           customer_short=EXCLUDED.customer_short,
           department=EXCLUDED.department,
           owner_name=EXCLUDED.owner_name,
           customer_contact_name=EXCLUDED.customer_contact_name,
           customer_contact_phone=EXCLUDED.customer_contact_phone,
           contract_amount_wan=EXCLUDED.contract_amount_wan,
           confirmed_revenue_wan=EXCLUDED.confirmed_revenue_wan,
           gross_margin_wan=EXCLUDED.gross_margin_wan,
           status=EXCLUDED.status,
           signed_date=EXCLUDED.signed_date`,
        [
          c.contract_no,
          c.customer_name,
          c.customer_short,
          c.department,
          c.owner_name,
          c.customer_contact_name,
          c.customer_contact_phone,
          c.contract_amount_wan,
          c.confirmed_revenue_wan,
          c.gross_margin_wan,
          c.status,
          c.signed_date,
        ],
      );
    }

    const projects = buildDeliveryProjects();
    for (const p of projects) {
      await bizPool.query(
        `INSERT INTO vast_biz.delivery_projects
           (project_code, project_name, customer_short, customer_name, department, dba_lead, db_version, sla_level, stage, health_status, go_live_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (project_code) DO UPDATE SET
           project_name=EXCLUDED.project_name,
           customer_short=EXCLUDED.customer_short,
           customer_name=EXCLUDED.customer_name,
           department=EXCLUDED.department,
           dba_lead=EXCLUDED.dba_lead,
           db_version=EXCLUDED.db_version,
           sla_level=EXCLUDED.sla_level,
           stage=EXCLUDED.stage,
           health_status=EXCLUDED.health_status,
           go_live_date=EXCLUDED.go_live_date`,
        [
          p.project_code,
          p.project_name,
          p.customer_short,
          p.customer_name,
          p.department,
          p.dba_lead,
          p.db_version,
          p.sla_level,
          p.stage,
          p.health_status,
          p.go_live_date,
        ],
      );
    }

    const budgets = buildDepartmentBudgets();
    for (const b of budgets) {
      await bizPool.query(
        `INSERT INTO vast_biz.department_budgets
           (fiscal_year, department, category, budget_wan, used_wan, usage_pct, alert_threshold_pct)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (fiscal_year, department, category) DO UPDATE SET
           budget_wan=EXCLUDED.budget_wan,
           used_wan=EXCLUDED.used_wan,
           usage_pct=EXCLUDED.usage_pct,
           alert_threshold_pct=EXCLUDED.alert_threshold_pct`,
        [b.fiscal_year, b.department, b.category, b.budget_wan, b.used_wan, b.usage_pct, b.alert_threshold_pct],
      );
    }

    const incidents = buildSlaIncidents();
    for (const inc of incidents) {
      await bizPool.query(
        `INSERT INTO vast_biz.product_sla_incidents
           (incident_no, customer_short, customer_name, department, severity, title, tapd_bug_id, status, reported_at, sla_deadline_hours)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (incident_no) DO UPDATE SET
           customer_short=EXCLUDED.customer_short,
           customer_name=EXCLUDED.customer_name,
           department=EXCLUDED.department,
           severity=EXCLUDED.severity,
           title=EXCLUDED.title,
           tapd_bug_id=EXCLUDED.tapd_bug_id,
           status=EXCLUDED.status,
           reported_at=EXCLUDED.reported_at,
           sla_deadline_hours=EXCLUDED.sla_deadline_hours`,
        [
          inc.incident_no,
          inc.customer_short,
          inc.customer_name,
          inc.department,
          inc.severity,
          inc.title,
          inc.tapd_bug_id,
          inc.status,
          inc.reported_at,
          inc.sla_deadline_hours,
        ],
      );
    }

    // 3. Seed all 64 employees into public.ng_users (active vs resigned; zhanghan & suqing as admin)
    const adminPwdHash = hashPassword(adminPassword);
    const staffPwdHash = hashPassword(COMPANY.staffPassword);

    for (const emp of EMPLOYEES) {
      const uid = `u_${emp.username}`;
      const isAdmin = Boolean(emp.isAdmin);
      const canCreateProject = Boolean(emp.isAdmin || emp.canReview);
      const isActive = emp.status !== 'resigned';
      const pwdHash = isAdmin ? adminPwdHash : staffPwdHash;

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
        [uid, emp.username, emp.fullName, emp.email, pwdHash, isAdmin, canCreateProject, isActive],
      );
    }

    const adminUserRow = (await pool.query(`SELECT id FROM public.ng_users WHERE username = 'zhanghan' LIMIT 1`)).rows[0];
    const adminUserId = adminUserRow.id;

    // 4. Seed Project proj_vastdb & Project Memberships
    await pool.query(
      `INSERT INTO public.ng_projects (id, name, description, created_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name,
         description=EXCLUDED.description,
         updated_at=NOW()`,
      [
        VAST_DATA_PROJECT_ID,
        '瀚海数据经营与制度分析中心',
        '瀚海数据股份有限公司（VastDB Tech）统一经营分析、大区行级隔离问数、客户 SLA 追踪与公司制度知识检索空间',
        adminUserId,
      ],
    );

    const { rows: allNgUsers } = await pool.query(`SELECT id, username, is_admin FROM public.ng_users`);
    const ngUserByUsername = new Map(allNgUsers.map((r) => [r.username, r]));

    for (const emp of EMPLOYEES) {
      const u = ngUserByUsername.get(emp.username);
      if (!u) continue;
      // Only zhanghan & suqing get project_admin (RLS admin bypass); regional heads get maintainer; others get viewer
      const role = emp.isAdmin ? 'project_admin' : emp.canReview ? 'maintainer' : 'viewer';
      await pool.query(
        `INSERT INTO public.ng_project_members (id, project_id, user_id, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (project_id, user_id) DO UPDATE SET role=EXCLUDED.role, updated_at=NOW()`,
        [`mem_vast_${emp.username}`, VAST_DATA_PROJECT_ID, u.id, role],
      );
    }

    // 5. Seed Default Models (zero-key local DSH planner + optional remote placeholders)
    await pool.query(
      `INSERT INTO public.ng_models (id, project_id, name, provider, category, model_name, api_base, api_key, dimension, is_default, is_enabled)
       VALUES
         ('mdl_dsh_local', NULL, 'DSH 语义确定性推理引擎', 'local-dsh', 'llm', 'dsh-planner-v1', 'local://dsh', '', NULL, TRUE, TRUE),
         ('mdl_deepseek_v3', NULL, 'DeepSeek-V3 (OpenAI Compatible)', 'deepseek', 'llm', 'deepseek-chat', 'https://api.deepseek.com/v1', '', NULL, FALSE, TRUE),
         ('mdl_bge_m3', NULL, 'BGE-M3 Embedding', 'openai-compatible', 'embedding', 'BAAI/bge-m3', 'http://127.0.0.1:11434/v1', '', 1024, TRUE, TRUE)
       ON CONFLICT (id) DO NOTHING`,
    );

    // 6. Register PostgreSQL Datasource pointing to vast_data (vast_biz)
    const pgConn = parsePgUrl(bizDatabaseUrl);
    await pool.query(
      `INSERT INTO public.ng_datasources
         (id, project_id, name, db_type, host, port, database_name, username, password, file_path, description, status, last_synced_at, created_by)
       VALUES ($1,$2,$3,'postgresql',$4,$5,$6,$7,$8,'',$9,'ready',NOW(),$10)
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name,
         host=EXCLUDED.host,
         port=EXCLUDED.port,
         database_name=EXCLUDED.database_name,
         username=EXCLUDED.username,
         password=EXCLUDED.password,
         description=EXCLUDED.description,
         status='ready',
         last_synced_at=NOW(),
         updated_at=NOW()`,
      [
        VAST_DATA_DATASOURCE_ID,
        VAST_DATA_PROJECT_ID,
        '瀚海经营与交付数仓（PostgreSQL · vast_biz）',
        pgConn.host,
        pgConn.port,
        pgConn.database,
        pgConn.username,
        pgConn.password,
        '瀚海数据股份有限公司核心经营分析库：包含销售合同、客户交付项目、部门预算与生产 SLA 故障 4 张业务表（全面启用大区 RLS 与手机号脱敏）',
        adminUserId,
      ],
    );

    // 7. Register 4 Table Schemas with SQL Row-Level Security (department <- dept, Fail-Closed) & Phone Column Masking
    const tableSchemas = [
      {
        id: 'tbl_vast_sales_contracts',
        table_name: 'sales_contracts',
        display_name: '政企销售合同台账表',
        description: '记录瀚海数据 24 家政企大客户合同金额、已确认营收、毛利、负责人与客户联系方式（启用部门 RLS 与客户手机号脱敏）',
        primary_time_column: 'signed_date',
        row_count: contracts.length,
        rls_column: 'department',
        rls_claim: 'dept',
        rls_bypass_admin: true,
        columns: [
          { name: 'contract_no', data_type: 'text', display_name: '合同编号', description: '唯一合同编码', is_visible: true, mask_rule: 'none' },
          { name: 'customer_name', data_type: 'text', display_name: '客户财务全称', description: '工商注册法定全称', is_visible: true, mask_rule: 'none' },
          { name: 'customer_short', data_type: 'text', display_name: '客户简称', description: 'OA/TAPD 常用简称（如苏移、江苏银行）', is_visible: true, mask_rule: 'none' },
          { name: 'department', data_type: 'text', display_name: '归属事业部', description: '行级安全隔离字段（华东事业部/华北事业部/华南事业部/驻场交付与DBA部）', is_visible: true, mask_rule: 'none' },
          { name: 'owner_name', data_type: 'text', display_name: '合同负责人', description: '销售或交付负责人姓名', is_visible: true, mask_rule: 'none' },
          { name: 'customer_contact_name', data_type: 'text', display_name: '客户联系人', description: '客户方主要对接人', is_visible: true, mask_rule: 'none' },
          { name: 'customer_contact_phone', data_type: 'text', display_name: '客户联系人手机号', description: '客户对接人 11 位手机号（已配置 phone 掩码脱敏）', is_visible: true, mask_rule: 'phone' },
          { name: 'contract_amount_wan', data_type: 'numeric', display_name: '合同金额（万元）', description: '含税签约总金额', is_visible: true, mask_rule: 'none' },
          { name: 'confirmed_revenue_wan', data_type: 'numeric', display_name: '已确认营收（万元）', description: '终验100%、初验70%、交付中/待验收0%', is_visible: true, mask_rule: 'none' },
          { name: 'gross_margin_wan', data_type: 'numeric', display_name: '已确认毛利（万元）', description: '按已确认营收核算的毛利额', is_visible: true, mask_rule: 'none' },
          { name: 'status', data_type: 'text', display_name: '合同验收状态', description: '已终验 / 已初验 / 交付中 / 待验收', is_visible: true, mask_rule: 'none' },
          { name: 'signed_date', data_type: 'date', display_name: '签约日期', description: '合同用印生效日期', is_visible: true, mask_rule: 'none' },
        ],
      },
      {
        id: 'tbl_vast_delivery_projects',
        table_name: 'delivery_projects',
        display_name: 'VastDB 客户交付项目表',
        description: '跟踪政企大客户 VastDB G100 交付阶段、版本、驻场 DBA 负责人、SLA 等级与健康度（启用部门 RLS）',
        primary_time_column: 'go_live_date',
        row_count: projects.length,
        rls_column: 'department',
        rls_claim: 'dept',
        rls_bypass_admin: true,
        columns: [
          { name: 'project_code', data_type: 'text', display_name: '项目编号', description: '唯一交付项目编码', is_visible: true, mask_rule: 'none' },
          { name: 'project_name', data_type: 'text', display_name: '项目名称', description: '项目全称', is_visible: true, mask_rule: 'none' },
          { name: 'customer_short', data_type: 'text', display_name: '客户简称', description: '关联 sales_contracts.customer_short', is_visible: true, mask_rule: 'none' },
          { name: 'customer_name', data_type: 'text', display_name: '客户全称', description: '客户法定全称', is_visible: true, mask_rule: 'none' },
          { name: 'department', data_type: 'text', display_name: '负责事业部', description: '行级安全隔离字段', is_visible: true, mask_rule: 'none' },
          { name: 'dba_lead', data_type: 'text', display_name: '首席驻场DBA', description: '现场驻场 DBA 负责人', is_visible: true, mask_rule: 'none' },
          { name: 'db_version', data_type: 'text', display_name: 'VastDB版本', description: '生产部署版本', is_visible: true, mask_rule: 'none' },
          { name: 'sla_level', data_type: 'text', display_name: 'SLA等级', description: '白金级 / 金牌级 / 标准级', is_visible: true, mask_rule: 'none' },
          { name: 'stage', data_type: 'text', display_name: '交付阶段', description: '联调交付 / 性能压测 / 灰度割接 / 上线稳定期', is_visible: true, mask_rule: 'none' },
          { name: 'health_status', data_type: 'text', display_name: '项目健康度', description: '绿色健康 / 黄色关注 / 红色预警', is_visible: true, mask_rule: 'none' },
          { name: 'go_live_date', data_type: 'date', display_name: '上线日期', description: '生产上线或计划上线日期', is_visible: true, mask_rule: 'none' },
        ],
      },
      {
        id: 'tbl_vast_department_budgets',
        table_name: 'department_budgets',
        display_name: '部门费用预算执行表',
        description: '记录 2026 财年各部门差旅费、招待费及项目经费预算执行与 85% 预警红线（启用部门 RLS）',
        primary_time_column: 'fiscal_year',
        row_count: budgets.length,
        rls_column: 'department',
        rls_claim: 'dept',
        rls_bypass_admin: true,
        columns: [
          { name: 'fiscal_year', data_type: 'integer', display_name: '财年', description: '预算财年（2026）', is_visible: true, mask_rule: 'none' },
          { name: 'department', data_type: 'text', display_name: '部门名称', description: '行级安全隔离字段', is_visible: true, mask_rule: 'none' },
          { name: 'category', data_type: 'text', display_name: '费用科目', description: '差旅费 / 业务招待费 / 部门运营与项目经费', is_visible: true, mask_rule: 'none' },
          { name: 'budget_wan', data_type: 'numeric', display_name: '年度预算（万元）', description: '核定年度预算额度', is_visible: true, mask_rule: 'none' },
          { name: 'used_wan', data_type: 'numeric', display_name: '已使用金额（万元）', description: '累计已报销及冻结金额', is_visible: true, mask_rule: 'none' },
          { name: 'usage_pct', data_type: 'numeric', display_name: '预算使用率（%）', description: '已使用占年度预算百分比', is_visible: true, mask_rule: 'none' },
          { name: 'alert_threshold_pct', data_type: 'numeric', display_name: '预警红线（%）', description: '差旅费预警红线为 85.00%', is_visible: true, mask_rule: 'none' },
        ],
      },
      {
        id: 'tbl_vast_sla_incidents',
        table_name: 'product_sla_incidents',
        display_name: '生产 SLA 故障与 TAPD 联动表',
        description: '记录客户生产环境 P0/P1/P2 级数据库故障、SLA 时限与 TAPD 内核缺陷单号（启用部门 RLS）',
        primary_time_column: 'reported_at',
        row_count: incidents.length,
        rls_column: 'department',
        rls_claim: 'dept',
        rls_bypass_admin: true,
        columns: [
          { name: 'incident_no', data_type: 'text', display_name: '故障编号', description: 'SLA 事故唯一单号', is_visible: true, mask_rule: 'none' },
          { name: 'customer_short', data_type: 'text', display_name: '客户简称', description: '关联客户简称', is_visible: true, mask_rule: 'none' },
          { name: 'customer_name', data_type: 'text', display_name: '客户全称', description: '客户法定全称', is_visible: true, mask_rule: 'none' },
          { name: 'department', data_type: 'text', display_name: '归属事业部', description: '行级安全隔离字段', is_visible: true, mask_rule: 'none' },
          { name: 'severity', data_type: 'text', display_name: '故障级别', description: 'P0 / P1 / P2', is_visible: true, mask_rule: 'none' },
          { name: 'title', data_type: 'text', display_name: '故障标题', description: '生产事故现象摘要', is_visible: true, mask_rule: 'none' },
          { name: 'tapd_bug_id', data_type: 'text', display_name: 'TAPD缺陷单号', description: '关联研发 TAPD 缺陷 ID', is_visible: true, mask_rule: 'none' },
          { name: 'status', data_type: 'text', display_name: '处置状态', description: '处理中 / 已修复待回归 / 已关闭', is_visible: true, mask_rule: 'none' },
          { name: 'reported_at', data_type: 'timestamptz', display_name: '上报时间', description: '故障首次触发与接报时间', is_visible: true, mask_rule: 'none' },
          { name: 'sla_deadline_hours', data_type: 'integer', display_name: 'SLA修复时限（小时）', description: '合同约定闭环时限', is_visible: true, mask_rule: 'none' },
        ],
      },
    ];

    for (const t of tableSchemas) {
      await pool.query(
        `INSERT INTO public.ng_table_schemas
           (id, project_id, datasource_id, schema_name, table_name, display_name, description, primary_time_column, row_count, columns_json, rls_column, rls_claim, rls_bypass_admin, is_enabled)
         VALUES ($1,$2,$3,'vast_biz',$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,TRUE)
         ON CONFLICT (datasource_id, schema_name, table_name) DO UPDATE SET
           display_name=EXCLUDED.display_name,
           description=EXCLUDED.description,
           primary_time_column=EXCLUDED.primary_time_column,
           row_count=EXCLUDED.row_count,
           columns_json=EXCLUDED.columns_json,
           rls_column=EXCLUDED.rls_column,
           rls_claim=EXCLUDED.rls_claim,
           rls_bypass_admin=EXCLUDED.rls_bypass_admin,
           is_enabled=TRUE,
           updated_at=NOW()`,
        [
          t.id,
          VAST_DATA_PROJECT_ID,
          VAST_DATA_DATASOURCE_ID,
          t.table_name,
          t.display_name,
          t.description,
          t.primary_time_column,
          t.row_count,
          JSON.stringify(t.columns),
          t.rls_column,
          t.rls_claim,
          t.rls_bypass_admin,
        ],
      );
    }

    // 8. Table Relations
    const relations = [
      ['rel_vast_proj_contract', 'vast_biz.delivery_projects', 'customer_short', 'vast_biz.sales_contracts', 'customer_short', 'N:N', '交付项目按客户简称关联销售合同'],
      ['rel_vast_inc_proj', 'vast_biz.product_sla_incidents', 'customer_short', 'vast_biz.delivery_projects', 'customer_short', 'N:1', '生产 SLA 故障按客户简称关联交付项目'],
      ['rel_vast_contract_budget', 'vast_biz.sales_contracts', 'department', 'vast_biz.department_budgets', 'department', 'N:1', '销售合同按归属事业部关联部门费用预算'],
    ];
    for (const [id, ft, fc, tt, tc, jt, desc] of relations) {
      await pool.query(
        `INSERT INTO public.ng_table_relations (id, project_id, datasource_id, from_table, from_column, to_table, to_column, join_type, description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO NOTHING`,
        [id, VAST_DATA_PROJECT_ID, VAST_DATA_DATASOURCE_ID, ft, fc, tt, tc, jt, desc],
      );
    }

    // 9. Seed 8 Verified MDL Metrics
    const metrics = [
      {
        id: 'met_vast_confirmed_revenue',
        name: '已确认营收',
        aliases: ['确认营收', '实收营收', '验收收入'],
        category: '财务营收',
        sql_formula: `SELECT department AS "事业部", ROUND(SUM(confirmed_revenue_wan)::numeric, 2) AS "已确认营收(万)", ROUND(SUM(contract_amount_wan)::numeric, 2) AS "合同总额(万)" FROM vast_biz.sales_contracts GROUP BY department ORDER BY SUM(confirmed_revenue_wan) DESC`,
        description: '按事业部统计已确认营收（终验100%、初验70%、交付中与待验收0%）及签约总额',
        related_tables: ['vast_biz.sales_contracts'],
      },
      {
        id: 'met_vast_contract_total',
        name: '合同签约总额',
        aliases: ['签约额', '总合同额', '大区签约'],
        category: '销售经营',
        sql_formula: `SELECT department AS "事业部", COUNT(*) AS "合同数", ROUND(SUM(contract_amount_wan)::numeric, 2) AS "合同签约总额(万)" FROM vast_biz.sales_contracts GROUP BY department ORDER BY SUM(contract_amount_wan) DESC`,
        description: '统计各事业部有效用印合同数量与含税签约总额（万元）',
        related_tables: ['vast_biz.sales_contracts'],
      },
      {
        id: 'met_vast_gross_margin_rate',
        name: '综合毛利率',
        aliases: ['毛利率', '项目毛利率'],
        category: '财务营收',
        sql_formula: `SELECT department AS "事业部", ROUND(SUM(gross_margin_wan)::numeric, 2) AS "毛利额(万)", ROUND((SUM(gross_margin_wan) / NULLIF(SUM(confirmed_revenue_wan), 0) * 100)::numeric, 2) AS "综合毛利率(%)" FROM vast_biz.sales_contracts GROUP BY department ORDER BY "综合毛利率(%)" DESC`,
        description: '已确认毛利额除以已确认营收百分比（整体考核底线 55%）',
        related_tables: ['vast_biz.sales_contracts'],
      },
      {
        id: 'met_vast_travel_budget_usage',
        name: '差旅预算使用率',
        aliases: ['差旅执行率', '差旅费使用率'],
        category: '费用管控',
        sql_formula: `SELECT department AS "部门", budget_wan AS "差旅预算(万)", used_wan AS "已使用(万)", usage_pct AS "使用率(%)", alert_threshold_pct AS "预警红线(%)" FROM vast_biz.department_budgets WHERE fiscal_year = 2026 AND category = '差旅费' ORDER BY usage_pct DESC`,
        description: '各部门 2026 财年差旅费执行进度与 85% 预警红线对比',
        related_tables: ['vast_biz.department_budgets'],
      },
      {
        id: 'met_vast_budget_alert_count',
        name: '超预算预警红线科目数',
        aliases: ['预算预警', '超红线部门'],
        category: '费用管控',
        sql_formula: `SELECT department AS "部门", category AS "科目", usage_pct AS "使用率(%)", alert_threshold_pct AS "红线(%)" FROM vast_biz.department_budgets WHERE fiscal_year = 2026 AND usage_pct >= alert_threshold_pct ORDER BY usage_pct DESC`,
        description: '识别 2026 财年已触发或超过预警红线（85%）的部门费用科目',
        related_tables: ['vast_biz.department_budgets'],
      },
      {
        id: 'met_vast_active_projects',
        name: '在交付与上线项目分布',
        aliases: ['交付项目数', '项目健康度'],
        category: '客户交付',
        sql_formula: `SELECT department AS "事业部", health_status AS "健康度", COUNT(*) AS "项目数" FROM vast_biz.delivery_projects GROUP BY department, health_status ORDER BY department, COUNT(*) DESC`,
        description: '按事业部与红黄绿健康度统计 VastDB G100 交付项目数量',
        related_tables: ['vast_biz.delivery_projects'],
      },
      {
        id: 'met_vast_p0_incidents',
        name: 'P0级SLA故障统计',
        aliases: ['阻断故障数', 'P0事件'],
        category: 'SLA保障',
        sql_formula: `SELECT incident_no AS "故障单号", customer_short AS "客户", department AS "事业部", title AS "故障摘要", tapd_bug_id AS "TAPD单号", status AS "状态" FROM vast_biz.product_sla_incidents WHERE severity = 'P0' ORDER BY reported_at DESC`,
        description: '列出所有 P0 级阻断性生产故障及关联 TAPD 内核缺陷单号',
        related_tables: ['vast_biz.product_sla_incidents'],
      },
      {
        id: 'met_vast_platinum_sla_rate',
        name: '白金级客户项目健康率',
        aliases: ['白金客户健康度', '白金SLA'],
        category: 'SLA保障',
        sql_formula: `SELECT department AS "事业部", COUNT(*) AS "白金项目总数", COUNT(*) FILTER (WHERE health_status = '绿色健康') AS "绿色健康数", ROUND((COUNT(*) FILTER (WHERE health_status = '绿色健康')::numeric / NULLIF(COUNT(*), 0) * 100), 2) AS "健康率(%)" FROM vast_biz.delivery_projects WHERE sla_level = '白金级' GROUP BY department ORDER BY "健康率(%)" ASC`,
        description: '衡量白金级 7×24 核心客户生产库运行健康比例',
        related_tables: ['vast_biz.delivery_projects'],
      },
    ];
    for (const m of metrics) {
      await pool.query(
        `INSERT INTO public.ng_metrics
           (id, project_id, datasource_id, name, aliases_json, category, sql_formula, description, related_tables_json, is_verified, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,TRUE,TRUE,$10)
         ON CONFLICT (id) DO UPDATE SET
           name=EXCLUDED.name,
           aliases_json=EXCLUDED.aliases_json,
           category=EXCLUDED.category,
           sql_formula=EXCLUDED.sql_formula,
           description=EXCLUDED.description,
           related_tables_json=EXCLUDED.related_tables_json,
           updated_at=NOW()`,
        [
          m.id,
          VAST_DATA_PROJECT_ID,
          VAST_DATA_DATASOURCE_ID,
          m.name,
          JSON.stringify(m.aliases),
          m.category,
          m.sql_formula,
          m.description,
          JSON.stringify(m.related_tables),
          adminUserId,
        ],
      );
    }

    // 10. Seed 12 Glossary Entries
    const glossary = [
      {
        id: 'gls_vast_suyi',
        term: '苏移',
        synonyms: ['江苏移动', 'JS移动', '江苏省移动通信有限公司', '中国移动通信集团江苏有限公司'],
        definition: '指向华东事业部白金级运营商客户：中国移动通信集团江苏有限公司（日常业务亦称江苏省移动通信有限公司 / 苏移），核心库部署 VastDB G100 v2.6。',
        filter_sql: "customer_short = '苏移'",
      },
      {
        id: 'gls_vast_zheyin',
        term: '浙银',
        synonyms: ['浙江民泰商业银行股份有限公司', '杭银', '杭州银行', '浙江城商行'],
        definition: '浙江区域商业银行客户简称，标准财务全称映射包含浙江民泰商业银行股份有限公司（专项合作口径）及华东事业部杭州银行股份有限公司（杭银）。',
        filter_sql: "customer_short = '杭银'",
      },
      {
        id: 'gls_vast_confirmed_rev',
        term: '已确认营收',
        synonyms: ['确认收入', '实收营收', '验收收入'],
        definition: '依据 2026 经营口径：已终验合同按 100% 确认，已初验合同按 70% 确认，交付中及待验收合同按 0% 确认，对应字段 sales_contracts.confirmed_revenue_wan。',
        filter_sql: "status IN ('已终验', '已初验')",
      },
      {
        id: 'gls_vast_travel_redline',
        term: '差旅预算预警红线',
        synonyms: ['85%红线', '预算红线', '差旅预警'],
        definition: '依据《2026年度差旅与招待费报销管理办法-v3.2》，部门年度差旅预算使用率达到 85% 触发预警红线，后续报销必须增加大区总经理加签及财务 BP 复核。',
        filter_sql: "category = '差旅费' AND usage_pct >= 85",
      },
      {
        id: 'gls_vast_platinum_sla',
        term: '白金SLA',
        synonyms: ['白金级', '7x24保障', '白金级SLA'],
        definition: '面向核心金融、运营商、电网客户的最高保障等级：4 小时响应 / 12 小时修复，P0 故障须 15 分钟内拉通内核研发并在 TAPD 提交四段式复盘。',
        filter_sql: "sla_level = '白金级'",
      },
      {
        id: 'gls_vast_p0',
        term: 'P0级故障',
        synonyms: ['阻断故障', 'P0事件', 'WAL死锁'],
        definition: '影响客户生产主库可用性或主备同步中断的最高等级生产事故，SLA 闭环时限 12 小时且必须关联 TAPD 内核缺陷单。',
        filter_sql: "severity = 'P0'",
      },
      {
        id: 'gls_vast_gross_margin',
        term: '毛利率',
        synonyms: ['综合毛利率', '项目毛利'],
        definition: 'SUM(gross_margin_wan) / NULLIF(SUM(confirmed_revenue_wan), 0) × 100%，全公司综合考核底线为 55%。',
        filter_sql: '',
      },
      {
        id: 'gls_vast_jsbank',
        term: '江苏银行',
        synonyms: ['苏行', '江苏银行股份有限公司'],
        definition: '华东事业部白金级金融大客户：江苏银行股份有限公司。',
        filter_sql: "customer_short = '江苏银行'",
      },
      {
        id: 'gls_vast_spdb',
        term: '浦发银行',
        synonyms: ['浦发', 'SPDB', '上海浦东发展银行股份有限公司'],
        definition: '华东事业部白金级金融大客户：上海浦东发展银行股份有限公司。',
        filter_sql: "customer_short = '浦发银行'",
      },
      {
        id: 'gls_vast_sgcc',
        term: '华北国网',
        synonyms: ['国网华北', '国家电网有限公司华北分部'],
        definition: '华北事业部白金级能源电力大客户：国家电网有限公司华北分部。',
        filter_sql: "customer_short = '华北国网'",
      },
      {
        id: 'gls_vast_ccb',
        term: '建行北分',
        synonyms: ['北京建行', '中国建设银行股份有限公司北京市分行'],
        definition: '华北事业部白金级金融大客户：中国建设银行股份有限公司北京市分行。',
        filter_sql: "customer_short = '建行北分'",
      },
      {
        id: 'gls_vast_g100',
        term: 'VastDB G100',
        synonyms: ['G100', '瀚海数据库', 'VastDB'],
        definition: '瀚海数据股份有限公司核心自研企业级关系型数据库产品（支持国密 SM4、高可用同城双活及 Oracle/PG 深度兼容）。',
        filter_sql: '',
      },
    ];
    for (const g of glossary) {
      await pool.query(
        `INSERT INTO public.ng_glossary
           (id, project_id, term, synonyms_json, definition, filter_sql, scope, is_active, created_by)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,'project',TRUE,$7)
         ON CONFLICT (id) DO UPDATE SET
           term=EXCLUDED.term,
           synonyms_json=EXCLUDED.synonyms_json,
           definition=EXCLUDED.definition,
           filter_sql=EXCLUDED.filter_sql,
           updated_at=NOW()`,
        [g.id, VAST_DATA_PROJECT_ID, g.term, JSON.stringify(g.synonyms), g.definition, g.filter_sql, adminUserId],
      );
    }

    // 11. Seed Disambiguation Memories
    const memories = [
      ['mem_vast_suyi', '江苏省移动通信有限公司', '苏移', 'vast_biz.sales_contracts', 'customer_short', '统一映射至客户简称字段'],
      ['mem_vast_east', '长三角', '华东事业部', 'vast_biz.sales_contracts', 'department', '地域简称映射至事业部'],
      ['mem_vast_north', '京津冀', '华北事业部', 'vast_biz.sales_contracts', 'department', '地域简称映射至事业部'],
      ['mem_vast_south', '大湾区', '华南事业部', 'vast_biz.sales_contracts', 'department', '地域简称映射至事业部'],
      ['mem_vast_dba', '原厂DBA', '驻场交付与DBA部', 'vast_biz.delivery_projects', 'department', '驻场团队部门映射'],
    ];
    for (const [id, phrase, canonical, tbl, col, notes] of memories) {
      await pool.query(
        `INSERT INTO public.ng_memories
           (id, project_id, phrase, canonical_value, target_table, target_column, notes, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8)
         ON CONFLICT (id) DO UPDATE SET canonical_value=EXCLUDED.canonical_value, notes=EXCLUDED.notes, updated_at=NOW()`,
        [id, VAST_DATA_PROJECT_ID, phrase, canonical, tbl, col, notes, adminUserId],
      );
    }

    // 12. Seed 10 Golden Vanna SQL Examples (all RLS-safe explicit FROM/JOIN; preserve customer_contact_phone column name for masking)
    const sqlExamples = [
      {
        id: 'ex_vast_01_dept_rev',
        question: '各事业部已确认营收和合同额排名是多少？',
        sql_query: `SELECT department AS "事业部", COUNT(*) AS "合同数", ROUND(SUM(contract_amount_wan)::numeric, 2) AS "合同总额(万)", ROUND(SUM(confirmed_revenue_wan)::numeric, 2) AS "已确认营收(万)", ROUND(SUM(gross_margin_wan)::numeric, 2) AS "已确认毛利(万)" FROM vast_biz.sales_contracts GROUP BY department ORDER BY SUM(confirmed_revenue_wan) DESC`,
        explanation: '按事业部汇总签约合同额、已确认营收与毛利排名（受 SQL 行级安全保护）',
        tags: ['事业部', '已确认营收', '合同额', '排名'],
      },
      {
        id: 'ex_vast_02_east_contacts',
        question: '华东事业部有哪些客户合同和联系方式？',
        sql_query: `SELECT contract_no AS "合同编号", customer_short AS "客户简称", customer_name AS "客户全称", department AS "事业部", owner_name AS "负责人", customer_contact_name AS "客户联系人", customer_contact_phone, contract_amount_wan AS "合同额(万)", confirmed_revenue_wan AS "已确认营收(万)", status AS "合同状态" FROM vast_biz.sales_contracts WHERE department = '华东事业部' ORDER BY contract_amount_wan DESC LIMIT 20`,
        explanation: '查询华东事业部客户合同明细及联系人方式（自动触发 customer_contact_phone 手机号掩码与大区 RLS 隔离）',
        tags: ['华东事业部', '客户合同', '联系方式', '手机号脱敏'],
      },
      {
        id: 'ex_vast_03_suyi_sla',
        question: '查询苏移的SLA故障与交付项目',
        sql_query: `SELECT p.project_code AS "项目编号", p.project_name AS "项目名称", p.customer_short AS "客户简称", p.department AS "事业部", p.dba_lead AS "驻场DBA", p.db_version AS "数据库版本", p.sla_level AS "SLA等级", p.health_status AS "健康度", i.incident_no AS "故障编号", i.severity AS "故障等级", i.title AS "故障标题", i.tapd_bug_id AS "TAPD缺陷单号", i.status AS "处置状态" FROM vast_biz.delivery_projects p LEFT JOIN vast_biz.product_sla_incidents i ON p.customer_short = i.customer_short WHERE p.customer_short = '苏移' ORDER BY i.reported_at DESC`,
        explanation: '关联查询苏移（中国移动通信集团江苏有限公司）交付项目状态与生产 SLA 故障及 TAPD 缺陷号',
        tags: ['苏移', 'SLA', '故障', '交付项目', 'TAPD'],
      },
      {
        id: 'ex_vast_04_travel_budget',
        question: '各部门差旅预算使用率分别是多少？',
        sql_query: `SELECT department AS "部门", category AS "费用科目", budget_wan AS "年度预算(万)", used_wan AS "已使用(万)", usage_pct AS "使用率(%)", alert_threshold_pct AS "预警红线(%)", CASE WHEN usage_pct >= alert_threshold_pct THEN '超85%红线预警' ELSE '正常' END AS "预算状态" FROM vast_biz.department_budgets WHERE fiscal_year = 2026 AND category = '差旅费' ORDER BY usage_pct DESC`,
        explanation: '查询 2026 财年各部门差旅预算额度、已用金额、使用率及是否触发 85% 预警红线',
        tags: ['差旅预算', '使用率', '预算预警', '85%红线'],
      },
      {
        id: 'ex_vast_05_p0_p1_incidents',
        question: '查询所有P0和P1级SLA生产故障及TAPD缺陷单号',
        sql_query: `SELECT incident_no AS "故障编号", customer_short AS "客户", department AS "事业部", severity AS "级别", title AS "故障摘要", tapd_bug_id AS "TAPD缺陷号", status AS "处置状态", sla_deadline_hours AS "SLA时限(小时)", reported_at AS "上报时间" FROM vast_biz.product_sla_incidents WHERE severity IN ('P0', 'P1') ORDER BY reported_at DESC`,
        explanation: '按时间倒序列出高优先级生产故障及对应 TAPD 追踪编号',
        tags: ['P0', 'P1', 'SLA', 'TAPD', '故障'],
      },
      {
        id: 'ex_vast_06_top_customers',
        question: '签约金额排名前10的客户及其联系方式是什么？',
        sql_query: `SELECT customer_short AS "客户简称", customer_name AS "客户全称", department AS "事业部", MAX(customer_contact_name) AS "主要联系人", MAX(customer_contact_phone) AS customer_contact_phone, COUNT(*) AS "合同数", ROUND(SUM(contract_amount_wan)::numeric, 2) AS "累计合同额(万)", ROUND(SUM(confirmed_revenue_wan)::numeric, 2) AS "已确认营收(万)" FROM vast_biz.sales_contracts GROUP BY customer_short, customer_name, department ORDER BY SUM(contract_amount_wan) DESC LIMIT 10`,
        explanation: '按客户维度汇总累计合同额 Top 10（自动对 customer_contact_phone 执行掩码脱敏）',
        tags: ['客户排名', 'Top10', '合同额', '联系方式'],
      },
      {
        id: 'ex_vast_07_budget_alerts',
        question: '哪些部门的费用预算超过了85%预警红线？',
        sql_query: `SELECT department AS "部门", category AS "费用科目", budget_wan AS "年度预算(万)", used_wan AS "已使用(万)", usage_pct AS "使用率(%)", alert_threshold_pct AS "预警红线(%)" FROM vast_biz.department_budgets WHERE fiscal_year = 2026 AND usage_pct >= alert_threshold_pct ORDER BY usage_pct DESC`,
        explanation: '筛选所有触发预算预警红线的部门与费用科目',
        tags: ['预警红线', '预算超标', '85%'],
      },
      {
        id: 'ex_vast_08_project_health',
        question: '各事业部VastDB交付项目健康度与版本分布统计',
        sql_query: `SELECT department AS "事业部", db_version AS "数据库版本", health_status AS "健康度", COUNT(*) AS "项目数" FROM vast_biz.delivery_projects GROUP BY department, db_version, health_status ORDER BY department, COUNT(*) DESC`,
        explanation: '统计各事业部在交付与已上线 VastDB G100 项目的版本及红黄绿健康分布',
        tags: ['交付项目', '健康度', '版本分布'],
      },
      {
        id: 'ex_vast_09_contract_status',
        question: '各验收状态的合同数量与营收确认汇总',
        sql_query: `SELECT status AS "验收状态", COUNT(*) AS "合同数", ROUND(SUM(contract_amount_wan)::numeric, 2) AS "合同总额(万)", ROUND(SUM(confirmed_revenue_wan)::numeric, 2) AS "已确认营收(万)" FROM vast_biz.sales_contracts GROUP BY status ORDER BY SUM(contract_amount_wan) DESC`,
        explanation: '按已终验、已初验、交付中、待验收汇总合同额与已确认营收',
        tags: ['验收状态', '已终验', '已初验', '营收确认'],
      },
      {
        id: 'ex_vast_10_north_contracts',
        question: '华北事业部有哪些客户合同和联系方式？',
        sql_query: `SELECT contract_no AS "合同编号", customer_short AS "客户简称", customer_name AS "客户全称", department AS "事业部", owner_name AS "负责人", customer_contact_name AS "客户联系人", customer_contact_phone, contract_amount_wan AS "合同额(万)", confirmed_revenue_wan AS "已确认营收(万)", status AS "合同状态" FROM vast_biz.sales_contracts WHERE department = '华北事业部' ORDER BY contract_amount_wan DESC LIMIT 20`,
        explanation: '查询华北事业部客户合同明细及联系人方式（受大区 RLS 隔离与手机号脱敏保护）',
        tags: ['华北事业部', '客户合同', '联系方式'],
      },
    ];
    for (const ex of sqlExamples) {
      await pool.query(
        `INSERT INTO public.ng_sql_examples
           (id, project_id, datasource_id, question, sql_query, explanation, tags_json, source, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'manual',TRUE,$8)
         ON CONFLICT (id) DO UPDATE SET
           question=EXCLUDED.question,
           sql_query=EXCLUDED.sql_query,
           explanation=EXCLUDED.explanation,
           tags_json=EXCLUDED.tags_json,
           updated_at=NOW()`,
        [
          ex.id,
          VAST_DATA_PROJECT_ID,
          VAST_DATA_DATASOURCE_ID,
          ex.question,
          ex.sql_query,
          ex.explanation,
          JSON.stringify(ex.tags),
          adminUserId,
        ],
      );
    }

    // 13. Seed Agent Settings & Benchmarks
    await pool.query(
      `INSERT INTO public.ng_agent_settings
         (project_id, system_rules, output_format, preset_questions_json, default_llm_model_id, default_embedding_model_id)
       VALUES ($1, $2, $3, $4::jsonb, 'mdl_dsh_local', 'mdl_bge_m3')
       ON CONFLICT (project_id) DO UPDATE SET
         system_rules=EXCLUDED.system_rules,
         output_format=EXCLUDED.output_format,
         preset_questions_json=EXCLUDED.preset_questions_json,
         updated_at=NOW()`,
      [
        VAST_DATA_PROJECT_ID,
        '严格遵守只读 SQL 护栏与行级安全（RLS）隔离策略；查询客户联系方式时自动执行手机号掩码；问制度文档时优先采信现行有效版本（明确区分已废止旧版）并标注 PageIndex 页码引用。',
        '先给出业务结论摘要，再附核心数据表或制度原件页码依据。',
        JSON.stringify([
          '各事业部已确认营收和合同额排名是多少？',
          '华东事业部有哪些客户合同和联系方式？',
          '查询苏移的SLA故障与交付项目',
          '各部门差旅预算使用率分别是多少？',
        ]),
      ],
    );

    const benchmarks = [
      ['bm_vast_1', sqlExamples[0].question, sqlExamples[0].sql_query, ['事业部', '营收']],
      ['bm_vast_2', sqlExamples[2].question, sqlExamples[2].sql_query, ['苏移', 'SLA']],
      ['bm_vast_3', sqlExamples[3].question, sqlExamples[3].sql_query, ['差旅预算', '85%红线']],
    ];
    for (const [id, q, sql, tags] of benchmarks) {
      await pool.query(
        `INSERT INTO public.ng_benchmarks (id, project_id, datasource_id, question, expected_sql, tags_json, last_status)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,'pending')
         ON CONFLICT (id) DO NOTHING`,
        [id, VAST_DATA_PROJECT_ID, VAST_DATA_DATASOURCE_ID, q, sql, JSON.stringify(tags)],
      );
    }

    // 14. Seed Knowledge Base & 5 Real Binary Office Documents (.docx & .xlsx) via neigong-data's real parseDocument pipeline
    await pool.query(
      `INSERT INTO public.ng_knowledge_bases
         (id, project_id, name, description, parse_strategy, embedding_model_id, created_by)
       VALUES ($1, $2, $3, $4, 'pageindex_hybrid', 'mdl_bge_m3', $5)
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name,
         description=EXCLUDED.description,
         updated_at=NOW()`,
      [
        VAST_DATA_KB_ID,
        VAST_DATA_PROJECT_ID,
        '瀚海数据公司制度与经营规范知识库',
        '收录瀚海数据股份有限公司差旅报销办法（含历史废止版比对）、经营考核口径、VastDB G100 SLA 规范与 Q4 预算应收基准表，支持 PageIndex 章节树与页码溯源',
        adminUserId,
      ],
    );

    const docs = buildKnowledgeDocuments(budgets);
    for (const doc of docs) {
      const fileHash = sha256Hex(doc.buffer);
      const { rows: existing } = await pool.query(
        `SELECT id, file_hash, file_path FROM public.ng_documents WHERE id = $1 LIMIT 1`,
        [doc.id],
      );
      if (existing.length && existing[0].file_hash === fileHash && existing[0].file_path && fs.existsSync(existing[0].file_path)) {
        continue;
      }

      const { filePath } = persistDocumentFile({
        storageDir,
        projectId: VAST_DATA_PROJECT_ID,
        docId: doc.id,
        filename: doc.filename,
        buffer: doc.buffer,
      });

      const parsed = await parseDocument({
        buffer: doc.buffer,
        filePath,
        pagesDir: '',
        filename: doc.filename,
        mimeType: doc.mimeType,
        config: { strategy: 'semantic', chunk_size: 600, chunk_overlap: 80, preserve_tables: true, render_pages: false },
      });

      await pool.query(
        `INSERT INTO public.ng_documents
           (id, project_id, kb_id, filename, mime_type, file_size, file_path, file_hash, page_count, pages_json, tree_index_json, status, parse_stage, parse_progress, parse_error, parse_meta_json, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,'ready','ready',100,'',$12::jsonb,$13)
         ON CONFLICT (id) DO UPDATE SET
           filename=EXCLUDED.filename,
           mime_type=EXCLUDED.mime_type,
           file_size=EXCLUDED.file_size,
           file_path=EXCLUDED.file_path,
           file_hash=EXCLUDED.file_hash,
           page_count=EXCLUDED.page_count,
           pages_json=EXCLUDED.pages_json,
           tree_index_json=EXCLUDED.tree_index_json,
           status='ready',
           parse_stage='ready',
           parse_progress=100,
           parse_meta_json=EXCLUDED.parse_meta_json,
           updated_at=NOW()`,
        [
          doc.id,
          VAST_DATA_PROJECT_ID,
          VAST_DATA_KB_ID,
          doc.filename,
          doc.mimeType,
          doc.buffer.length,
          filePath,
          fileHash,
          parsed.pageCount,
          JSON.stringify(parsed.pages),
          JSON.stringify(parsed.tree),
          JSON.stringify(parsed.meta || {}),
          adminUserId,
        ],
      );

      await pool.query(`DELETE FROM public.ng_doc_chunks WHERE document_id = $1`, [doc.id]);
      for (const ch of parsed.chunks) {
        const kw = Array.isArray(ch.keywords) ? ch.keywords.join(' ') : String(ch.keywords || '');
        await pool.query(
          `INSERT INTO public.ng_doc_chunks
             (id, project_id, kb_id, document_id, page_no, chunk_index, heading, section_path, chunk_type, token_count, content, keywords)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            `chk_${doc.id}_${ch.chunk_index}`,
            VAST_DATA_PROJECT_ID,
            VAST_DATA_KB_ID,
            doc.id,
            ch.page_no,
            ch.chunk_index,
            ch.heading || '',
            ch.section_path || ch.heading || '',
            ch.chunk_type || 'text',
            ch.token_count || 0,
            ch.content,
            kw,
          ],
        );
      }
    }

    // 15. Seed Published MCP Publish Group (vastdb-exec-bi) bound to datasource + knowledge base
    await pool.query(
      `INSERT INTO public.ng_publish_groups
         (id, project_id, name, description, api_key, allowed_modes_json, bound_datasource_ids_json, bound_kb_ids_json, is_enabled, created_by)
       VALUES ($1,$2,$3,$4,$5,'["ask_data","ask_doc"]'::jsonb,$6::jsonb,$7::jsonb,TRUE,$8)
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name,
         description=EXCLUDED.description,
         allowed_modes_json=EXCLUDED.allowed_modes_json,
         bound_datasource_ids_json=EXCLUDED.bound_datasource_ids_json,
         bound_kb_ids_json=EXCLUDED.bound_kb_ids_json,
         is_enabled=TRUE,
         updated_at=NOW()`,
      [
        VAST_DATA_PUBLISH_GROUP_ID,
        VAST_DATA_PROJECT_ID,
        VAST_DATA_PUBLISH_GROUP_SLUG,
        '瀚海数据股份有限公司经营问数与公司制度知识检索 MCP 服务（支持内功台 ee_jwt 实名保权、大区 SQL 行级安全隔离与手机号脱敏）',
        VAST_DATA_PUBLISH_API_KEY,
        JSON.stringify([VAST_DATA_DATASOURCE_ID]),
        JSON.stringify([VAST_DATA_KB_ID]),
        adminUserId,
      ],
    );

    const mcpUrl = `${baseUrl}/api/mcp/v1/projects/${VAST_DATA_PROJECT_ID}`;
    return {
      projectId: VAST_DATA_PROJECT_ID,
      datasourceId: VAST_DATA_DATASOURCE_ID,
      kbId: VAST_DATA_KB_ID,
      publishGroupId: VAST_DATA_PUBLISH_GROUP_ID,
      publishGroupSlug: VAST_DATA_PUBLISH_GROUP_SLUG,
      apiKey: VAST_DATA_PUBLISH_API_KEY,
      mcpUrl,
      counts: {
        users: EMPLOYEES.length,
        sales_contracts: contracts.length,
        delivery_projects: projects.length,
        department_budgets: budgets.length,
        product_sla_incidents: incidents.length,
        metrics: metrics.length,
        glossary: glossary.length,
        sql_examples: sqlExamples.length,
        documents: docs.length,
      },
    };
  } finally {
    await pool.end();
    if (bizPool !== pool) {
      await bizPool.end();
    }
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  seedNeigongData()
    .then((res) => {
      console.log(
        `[seed-neigong-data] 瀚海数据 NeiGong-Data 初始化完成: project=${res.projectId}, publishGroup=${res.publishGroupSlug}, mcpUrl=${res.mcpUrl}`,
      );
      console.log('[seed-neigong-data] 统计:', JSON.stringify(res.counts));
    })
    .catch((err) => {
      console.error('[seed-neigong-data] 初始化失败:', err);
      process.exitCode = 1;
    });
}
