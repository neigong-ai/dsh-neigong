# frozen_string_literal: true

# 瀚海数据股份有限公司（VastDB Tech）协同办公平台 (Redmine 6 OA) 幂等企业数据初始化脚本
# 通过 `docker exec -i dsh-poc-vastdb-oa bundle exec rails runner -` 执行

require 'json'

if Tracker.count == 0
  Redmine::DefaultData::Loader.load('zh')
end

Setting.default_language = 'zh'
Setting.app_title = '瀚海数据协同办公平台 (OA)'
Setting.rest_api_enabled = '1'
Setting.login_required = '1'
Setting.user_format = 'lastname_firstname'

admin = User.find_by!(login: 'admin')
admin.update_column(:must_change_passwd, false) if admin.respond_to?(:must_change_passwd)
admin.update_column(:language, 'zh')
admin_api_key = admin.api_key

# 1. 角色定义
def ensure_role(name, visibility, permissions)
  r = Role.find_or_initialize_by(name: name)
  r.issues_visibility = visibility
  r.users_visibility = 'all'
  r.permissions = permissions
  r.save!
  r
end

role_mgr = ensure_role(
  '部门审批主管',
  'all',
  %i[
    view_issues add_issues edit_issues delete_issues
    add_issue_notes edit_issue_notes view_private_notes
    set_issues_private set_own_issues_private
    manage_issue_relations
  ]
)

role_member = ensure_role(
  '协同办公成员',
  'default',
  %i[
    view_issues add_issues edit_issues
    add_issue_notes set_own_issues_private
  ]
)

role_auditor = ensure_role(
  '只读审计员',
  'default',
  %i[view_issues]
)

# 2. 审批状态定义
def ensure_status(name, is_closed)
  s = IssueStatus.find_or_initialize_by(name: name)
  s.is_closed = is_closed
  s.save!
  s
end

st_pending  = ensure_status('待审批', false)
st_stalled  = ensure_status('节点滞留预警', false)
st_approved = ensure_status('已批准归档', true)
st_rejected = ensure_status('已驳回', true)
all_oa_statuses = [st_pending, st_stalled, st_approved, st_rejected]

# 3. 优先级保底
if IssuePriority.count == 0
  IssuePriority.create!(name: '普通', is_default: true, active: true)
  IssuePriority.create!(name: '高', is_default: false, active: true)
  IssuePriority.create!(name: '紧急', is_default: false, active: true)
end
prio_normal = IssuePriority.find_by(is_default: true) || IssuePriority.first
prio_high   = IssuePriority.where('position > ?', prio_normal.position).order(:position).first || prio_normal

# 4. OA 流程单据类型（Trackers）
def ensure_tracker(name, default_status)
  t = Tracker.find_or_initialize_by(name: name)
  t.default_status = default_status
  t.save!
  t
end

tr_travel = ensure_tracker('出差申请单', st_pending)
tr_seal   = ensure_tracker('合同用印审批', st_pending)
tr_sla    = ensure_tracker('客户SLA档案', st_pending)
tr_proc   = ensure_tracker('行政采购审批', st_pending)
oa_trackers = [tr_travel, tr_seal, tr_sla, tr_proc]

# 5. 工作流状态流转规则（幂等配置，确保所有 OA 角色可正常流转审批单）
[role_mgr, role_member].each do |role|
  oa_trackers.each do |tracker|
    all_oa_statuses.each do |old_st|
      all_oa_statuses.each do |new_st|
        next if old_st.id == new_st.id
        WorkflowTransition.find_or_create_by!(
          tracker_id: tracker.id,
          role_id: role.id,
          old_status_id: old_st.id,
          new_status_id: new_st.id
        )
      end
    end
  end
end

# 6. 自定义字段（IssueCustomField，全局生效并绑定全部 OA 流程类型）
def ensure_custom_field(name, field_format, trackers)
  cf = IssueCustomField.find_or_initialize_by(name: name)
  cf.field_format = field_format
  cf.is_for_all = true
  cf.is_filter = true
  cf.searchable = (field_format == 'string')
  cf.visible = true
  cf.save!
  cf.trackers = (cf.trackers.to_a + trackers).uniq
  cf.save!
  cf
end

cf_flow_no    = ensure_custom_field('OA流程编号', 'string', oa_trackers)
cf_cust_short = ensure_custom_field('客户简称', 'string', oa_trackers)
cf_stay_hours = ensure_custom_field('停留小时数', 'int', oa_trackers)
cf_tapd_id    = ensure_custom_field('关联TAPD缺陷号', 'string', oa_trackers)

# 7. 部门级私密协同空间（Projects，全部 is_public: false）
def ensure_project(identifier, name, description, trackers)
  p = Project.find_by(identifier: identifier)
  unless p
    p = Project.new(
      identifier: identifier,
      name: name,
      description: description,
      is_public: false,
      enabled_module_names: ['issue_tracking']
    )
    p.trackers = trackers
    p.save!
  else
    p.name = name
    p.description = description
    p.is_public = false
    p.enabled_module_names = ['issue_tracking']
    p.trackers = trackers
    p.save!
  end
  p
end

p_east  = ensure_project('oa-east',  '华东事业部协同办公',   '华东事业部日常出差、项目交付与内部协同审批空间', oa_trackers)
p_north = ensure_project('oa-north', '华北事业部协同办公',   '华北事业部日常出差、售前立项与政企项目协同空间', oa_trackers)
p_south = ensure_project('oa-south', '华南事业部协同办公',   '华南事业部日常出差、客户交付与区域业务协同空间', oa_trackers)
p_seal  = ensure_project('oa-seal',  '集团合同用印审批中心', '瀚海数据股份有限公司合同用印、验收单盖章与法务财务联审台账', oa_trackers)
p_sla   = ensure_project('oa-sla',   '政企大客户SLA总台账',  'VastDB G100 政企大客户原厂维保等级、驻场 DBA 与线上缺陷关联总台账', oa_trackers)

# 8. 员工账号（工号小写登录，统一密码 Staff@VastDB2026!，注意：不创建 wuxin 以触发未映射拦截）
STAFF_PASSWORD = ENV.fetch('VAST_STAFF_PASSWORD', 'Staff@VastDB2026!')

def ensure_user(login, mail, lastname, firstname, status)
  u = User.find_by(login: login)
  unless u
    u = User.new(
      login: login,
      lastname: lastname,
      firstname: firstname,
      mail: mail,
      language: 'zh',
      mail_notification: 'none'
    )
    u.password = STAFF_PASSWORD
    u.password_confirmation = STAFF_PASSWORD
    u.must_change_passwd = false
    u.status = User::STATUS_ACTIVE
    u.save!
  else
    u.lastname = lastname
    u.firstname = firstname
    u.mail = mail
    u.language = 'zh'
    u.mail_notification = 'none'
    u.password = STAFF_PASSWORD
    u.password_confirmation = STAFF_PASSWORD
    u.must_change_passwd = false
    u.save!
  end
  # 确保生成 API Key（需在锁定前生成以便审计记录完整）
  u.api_key
  u.update_column(:status, status)
  u.reload
end

u_zhanghan = ensure_user('vd0002', 'zhanghan@vastdb.cn', '张', '瀚',   User::STATUS_ACTIVE)
u_linxi    = ensure_user('vd0108', 'linxi@vastdb.cn',    '林', '溪',   User::STATUS_ACTIVE)
u_linxi02  = ensure_user('vd0233', 'linxi02@vastdb.cn',  '林', '曦',   User::STATUS_ACTIVE)
u_chenmo   = ensure_user('vd0142', 'chenmo@vastdb.cn',   '陈', '默',   User::STATUS_ACTIVE)
u_zhouming = ensure_user('vd0215', 'zhouming@vastdb.cn', '周', '明',   User::STATUS_ACTIVE)
u_wujian   = ensure_user('vd0056', 'wujian@vastdb.cn',   '武', '建明', User::STATUS_ACTIVE)
u_suqing   = ensure_user('vd0031', 'suqing@vastdb.cn',   '苏', '晴',   User::STATUS_ACTIVE)
u_wangmin  = ensure_user('vd0019', 'wangmin@vastdb.cn',  '王', '敏',   User::STATUS_ACTIVE)
u_zhaogang = ensure_user('vd0177', 'zhaogang@vastdb.cn', '赵', '刚',   User::STATUS_LOCKED)

# 9. 项目成员与角色权限分配
def ensure_member(project, user, role)
  m = Member.find_by(project_id: project.id, user_id: user.id)
  if m
    m.roles = [role]
    m.save!
  else
    m = Member.new(project: project, principal: user)
    m.roles = [role]
    m.save!
  end
  m
end

# 张瀚（高级副总裁）：全部 5 个空间审批主管
[p_east, p_north, p_south, p_seal, p_sla].each { |p| ensure_member(p, u_zhanghan, role_mgr) }

# 苏晴（财务 BP 主管）：全部 5 个空间审批主管
[p_seal, p_east, p_north, p_south, p_sla].each { |p| ensure_member(p, u_suqing, role_mgr) }

# 林溪（华东大区总）：华东 + 用印 + SLA 审批主管
[p_east, p_seal, p_sla].each { |p| ensure_member(p, u_linxi, role_mgr) }

# 林曦（工具与生态部，同音防混用样本）：仅 SLA 成员
ensure_member(p_sla, u_linxi02, role_member)

# 陈默（华北销售）：仅华北 + SLA 成员（不可见华东与用印私密空间）
[p_north, p_sla].each { |p| ensure_member(p, u_chenmo, role_member) }

# 周明（华东驻场 DBA）：华东 + SLA 成员
[p_east, p_sla].each { |p| ensure_member(p, u_zhouming, role_member) }

# 武建明（内核主程）：SLA + 华东成员
[p_sla, p_east].each { |p| ensure_member(p, u_wujian, role_member) }

# 王敏（高级 HRBP）：SLA 成员
ensure_member(p_sla, u_wangmin, role_member)

# 赵刚（已离职锁定账号）：保留原华南成员关系但账号已 STATUS_LOCKED
ensure_member(p_south, u_zhaogang, role_member)

# 10. OA 业务流程工单（幂等按 project_id + subject 创建或更新）
def ensure_issue(opts)
  project  = opts.fetch(:project)
  subject  = opts.fetch(:subject)
  iss = Issue.find_by(project_id: project.id, subject: subject) || Issue.new(project: project, subject: subject)
  iss.tracker     = opts.fetch(:tracker)
  iss.status      = opts.fetch(:status)
  iss.priority    = opts.fetch(:priority)
  iss.author      = opts.fetch(:author)
  iss.assigned_to = opts[:assigned_to]
  iss.description = opts.fetch(:description)
  iss.is_private  = opts.fetch(:is_private, false)
  iss.custom_field_values = opts[:custom_fields] if opts[:custom_fields]
  iss.save!
  iss
end

seeded_issues = []

# 华东事业部出差申请
seeded_issues << ensure_issue(
  project: p_east,
  tracker: tr_travel,
  status: st_approved,
  priority: prio_normal,
  author: u_zhouming,
  assigned_to: u_linxi,
  subject: '[LC-CC-20261203-018] 周明-江苏移动(苏移)南京12天驻场保障出差申请',
  description: <<~DESC,
    【出差申请单详情】
    - 流程编号：LC-CC-20261203-018
    - 申请人：周明（工号 VD0215，华东事业部 · 华东首席驻场 DBA）
    - 出差时间：2026-12-03 至 2026-12-14（共计 12 天）
    - 出差地点：江苏省南京市
    - 服务客户：江苏省移动通信有限公司（中国移动通信集团江苏有限公司 / 简称：苏移）
    - 出差事由：VastDB G100 v2.6 核心账务库国产化割接与 P0 生产缺陷现场驻场保障。
    - 预算归属：华东事业部差旅费预算（DEPT_EAST_TRAVEL）
    - 审批结论：华东大区总经理林溪已审批通过并归档，支持后续财务系统按实报销。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-CC-20261203-018',
    cf_cust_short.id => '苏移',
    cf_stay_hours.id => '0'
  }
)

seeded_issues << ensure_issue(
  project: p_east,
  tracker: tr_travel,
  status: st_approved,
  priority: prio_normal,
  author: u_linxi,
  assigned_to: u_zhanghan,
  subject: '[LC-CC-20261212-025] 林溪-杭州浙银核心库二期回款推进出差申请',
  description: <<~DESC,
    【出差申请单详情】
    - 流程编号：LC-CC-20261212-025
    - 申请人：林溪（工号 VD0108，华东大区总经理）
    - 出差时间：2026-12-12 至 2026-12-14（共计 3 天）
    - 出差地点：浙江省杭州市
    - 服务客户：浙江民泰商业银行股份有限公司（简称：浙银）
    - 出差事由：推进核心外围库二期终验单签字及 92.5 万元逾期应收款项回款沟通。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-CC-20261212-025',
    cf_cust_short.id => '浙银',
    cf_stay_hours.id => '0'
  }
)

# 集团合同用印审批中心（3 笔核心滞留预警单）
seeded_issues << ensure_issue(
  project: p_seal,
  tracker: tr_seal,
  status: st_stalled,
  priority: prio_high,
  author: u_linxi,
  assigned_to: u_suqing,
  subject: '[LC-YY-20261209-004] 苏移2026年度VastDB原厂维保续签合同用印审批(168万)',
  description: <<~DESC,
    【合同用印审批单】
    - 流程编号：LC-YY-20261209-004
    - 关联合同：HT-2026-HD-001
    - 签约客户：江苏省移动通信有限公司（中国移动通信集团江苏有限公司 / 简称：苏移）
    - 所属部门：华东事业部
    - 合同金额：¥1,680,000（168万元人民币）
    - 审批状态：节点滞留预警（当前在财务管理部苏晴节点已停留 96 小时，超出 48 小时红线）
    - 业务影响：逾期未用印将阻塞苏移 168 万维保尾款开票与年内回款计划，请尽快协同催办。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-YY-20261209-004',
    cf_cust_short.id => '苏移',
    cf_stay_hours.id => '96'
  }
)

seeded_issues << ensure_issue(
  project: p_seal,
  tracker: tr_seal,
  status: st_stalled,
  priority: prio_high,
  author: u_linxi,
  assigned_to: u_zhanghan,
  subject: '[LC-YY-20261210-011] 浙银核心外围库二期验收单盖章审批(92.5万)',
  description: <<~DESC,
    【合同用印审批单】
    - 流程编号：LC-YY-20261210-011
    - 关联合同：HT-2026-HD-002
    - 签约客户：浙江民泰商业银行股份有限公司（简称：浙银）
    - 所属部门：华东事业部
    - 验收金额：¥925,000（92.5万元人民币）
    - 审批状态：节点滞留预警（当前在总经办张瀚审批节点已停留 82 小时）
    - 业务影响：终验盖章滞留导致财务收入确认与 95 天超期应收催收无法闭环。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-YY-20261210-011',
    cf_cust_short.id => '浙银',
    cf_stay_hours.id => '82'
  }
)

seeded_issues << ensure_issue(
  project: p_seal,
  tracker: tr_seal,
  status: st_stalled,
  priority: prio_high,
  author: u_zhouming,
  assigned_to: u_suqing,
  subject: '[LC-YY-20261211-019] 沪数政务云扩容补充协议用印审批(115万)',
  description: <<~DESC,
    【合同用印审批单】
    - 流程编号：LC-YY-20261211-019
    - 关联合同：HT-2026-HD-003
    - 签约客户：上海市大数据中心（简称：沪数）
    - 所属部门：华东事业部
    - 协议金额：¥1,150,000（115万元人民币）
    - 审批状态：节点滞留预警（当前在财务用印复核节点已停留 76 小时）
    - 业务影响：补充协议涵盖政务云节点扩容许可，法务条款已审核完毕，等待用印归档。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-YY-20261211-019',
    cf_cust_short.id => '沪数',
    cf_stay_hours.id => '76'
  }
)

# 政企大客户 SLA 总台账（5 家核心政企大客户，含苏移与浙银真实 TAPD 缺陷号关联）
seeded_issues << ensure_issue(
  project: p_sla,
  tracker: tr_sla,
  status: st_pending,
  priority: prio_high,
  author: u_zhouming,
  assigned_to: u_wujian,
  subject: '[SLA-苏移] 江苏省移动通信有限公司 — 白金SLA(4h响应/12h修复) 驻场档案',
  description: <<~DESC,
    【政企大客户 SLA 保障档案】
    - 档案编号：SLA-JSMCC
    - 客户全称：江苏省移动通信有限公司（中国移动通信集团江苏有限公司）
    - 客户简称：苏移（别名：江苏移动、JS移动）
    - 归属部门：华东事业部（客户经理：林溪 VD0108）
    - 驻场 DBA：周明（工号 VD0215，常驻南京）
    - 生产版本：VastDB G100 v2.6 企业版（同城双活核心账务库）
    - 服务等级：白金 SLA — 7×24 全天候保障，常规告警 4h 响应 / 12h 修复；P0 故障 15 分钟建群响应 / 2h 业务恢复
    - 关联线上 TAPD 缺陷号：1139701375001077299（向量索引相关子查询并发崩溃，处理人：武建明）
  DESC
  custom_fields: {
    cf_flow_no.id => 'SLA-JSMCC',
    cf_cust_short.id => '苏移',
    cf_tapd_id.id => '1139701375001077299'
  }
)

seeded_issues << ensure_issue(
  project: p_sla,
  tracker: tr_sla,
  status: st_pending,
  priority: prio_high,
  author: u_linxi,
  assigned_to: u_wujian,
  subject: '[SLA-浙银] 浙江民泰商业银行股份有限公司 — 白金SLA(4h响应/12h修复) 驻场档案',
  description: <<~DESC,
    【政企大客户 SLA 保障档案】
    - 档案编号：SLA-ZJMT
    - 客户全称：浙江民泰商业银行股份有限公司
    - 客户简称：浙银
    - 归属部门：华东事业部
    - 生产版本：VastDB G100 v2.2.10（核心外围及信贷核算库）
    - 服务等级：白金 SLA — 4h 响应 / 12h 修复
    - 关联线上 TAPD 缺陷号：1139701375001077293（批量夜间跑批锁等待超时优化，处理人：武建明）
  DESC
  custom_fields: {
    cf_flow_no.id => 'SLA-ZJMT',
    cf_cust_short.id => '浙银',
    cf_tapd_id.id => '1139701375001077293'
  }
)

seeded_issues << ensure_issue(
  project: p_sla,
  tracker: tr_sla,
  status: st_pending,
  priority: prio_normal,
  author: u_zhouming,
  assigned_to: u_linxi,
  subject: '[SLA-沪数] 上海市大数据中心 — 金牌SLA(8h响应/24h修复) 政务云档案',
  description: <<~DESC,
    【政企大客户 SLA 保障档案】
    - 档案编号：SLA-SHDATA
    - 客户全称：上海市大数据中心
    - 客户简称：沪数
    - 归属部门：华东事业部
    - 生产版本：VastDB G100 v2.2.10（一网通办政务云底座）
    - 服务等级：金牌 SLA — 5×12 保障，8h 响应 / 24h 修复
  DESC
  custom_fields: {
    cf_flow_no.id => 'SLA-SHDATA',
    cf_cust_short.id => '沪数'
  }
)

seeded_issues << ensure_issue(
  project: p_sla,
  tracker: tr_sla,
  status: st_pending,
  priority: prio_normal,
  author: u_chenmo,
  assigned_to: u_wujian,
  subject: '[SLA-京银] 北京银行股份有限公司 — 白金SLA(4h响应/12h修复) 金融档案',
  description: <<~DESC,
    【政企大客户 SLA 保障档案】
    - 档案编号：SLA-BJCB
    - 客户全称：北京银行股份有限公司
    - 客户简称：京银
    - 归属部门：华北事业部（客户经理：陈默 VD0142）
    - 生产版本：VastDB G100 v2.3.0-rc1（信创金融核心替代集群）
    - 服务等级：白金 SLA — 7×24 全天候保障，4h 响应 / 12h 修复
  DESC
  custom_fields: {
    cf_flow_no.id => 'SLA-BJCB',
    cf_cust_short.id => '京银'
  }
)

seeded_issues << ensure_issue(
  project: p_sla,
  tracker: tr_sla,
  status: st_pending,
  priority: prio_normal,
  author: u_zhanghan,
  assigned_to: u_wujian,
  subject: '[SLA-粤电] 广东电网有限责任公司 — 白金SLA(4h响应/12h修复) 电力档案',
  description: <<~DESC,
    【政企大客户 SLA 保障档案】
    - 档案编号：SLA-GDGRID
    - 客户全称：广东电网有限责任公司
    - 客户简称：粤电
    - 归属部门：华南事业部
    - 生产版本：VastDB G100 v2.2.10（调度与计量业务核心库）
    - 服务等级：白金 SLA — 7×24 全天候保障，4h 响应 / 12h 修复
  DESC
  custom_fields: {
    cf_flow_no.id => 'SLA-GDGRID',
    cf_cust_short.id => '粤电'
  }
)

# 华北事业部私密协同流程（验证华北 vs 华东部门隔离）
seeded_issues << ensure_issue(
  project: p_north,
  tracker: tr_travel,
  status: st_approved,
  priority: prio_normal,
  author: u_chenmo,
  assigned_to: u_zhanghan,
  subject: '[LC-CC-20261208-031] 陈默-北京银行(京银)核心替代POC汇报出差申请',
  description: <<~DESC,
    【出差申请单详情】
    - 流程编号：LC-CC-20261208-031
    - 申请人：陈默（工号 VD0142，华北事业部高级客户经理）
    - 出差时间：2026-12-08 至 2026-12-10（共计 3 天）
    - 服务客户：北京银行股份有限公司（简称：京银）
    - 出差事由：金融街总行科技部 VastDB G100 核心替代架构评审与合同付款节点对齐。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-CC-20261208-031',
    cf_cust_short.id => '京银',
    cf_stay_hours.id => '0'
  }
)

seeded_issues << ensure_issue(
  project: p_north,
  tracker: tr_proc,
  status: st_pending,
  priority: prio_normal,
  author: u_chenmo,
  assigned_to: u_suqing,
  subject: '[LC-CG-20261214-007] 华北事业部-国网信通压测一体机临时采购审批',
  description: <<~DESC,
    【行政采购审批单】
    - 流程编号：LC-CG-20261214-007
    - 申请人：陈默（工号 VD0142，华北事业部）
    - 服务客户：国家电网信息通信有限公司（简称：国网信通）
    - 采购内容：国产鲲鹏 920 服务器压测节点租赁（用于 2026 Q4 电力调度库性能验收）。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-CG-20261214-007',
    cf_cust_short.id => '国网信通',
    cf_stay_hours.id => '28'
  }
)

# 华南事业部私密协同流程
seeded_issues << ensure_issue(
  project: p_south,
  tracker: tr_travel,
  status: st_approved,
  priority: prio_normal,
  author: u_zhanghan,
  assigned_to: u_suqing,
  subject: '[LC-CC-20261205-042] 华南交付组-广东电网(粤电)年终巡检保障申请',
  description: <<~DESC,
    【出差申请单详情】
    - 流程编号：LC-CC-20261205-042
    - 归属部门：华南事业部
    - 服务客户：广东电网有限责任公司（简称：粤电）
    - 出差事由：广州天河数据中心 VastDB G100 年度高可用切换演练与巡检交付。
  DESC
  custom_fields: {
    cf_flow_no.id => 'LC-CC-20261205-042',
    cf_cust_short.id => '粤电',
    cf_stay_hours.id => '0'
  }
)

users_out = [
  u_zhanghan, u_linxi, u_linxi02, u_chenmo, u_zhouming,
  u_wujian, u_suqing, u_wangmin, u_zhaogang
].each_with_object({}) do |u, acc|
  acc[u.login] = {
    id: u.id,
    login: u.login,
    name: "#{u.lastname}#{u.firstname}",
    email: u.mail,
    status: u.status,
    locked: u.status == User::STATUS_LOCKED,
    api_key: u.api_key
  }
end

projects_out = [p_east, p_north, p_south, p_seal, p_sla].each_with_object({}) do |p, acc|
  acc[p.identifier] = { id: p.id, identifier: p.identifier, name: p.name, is_public: p.is_public }
end

issues_out = seeded_issues.map do |iss|
  cf_map = {}
  iss.custom_field_values.each do |cfv|
    cf_map[cfv.custom_field.name] = cfv.value unless cfv.value.nil? || cfv.value.to_s.empty?
  end
  {
    id: iss.id,
    project: iss.project.identifier,
    tracker: iss.tracker.name,
    status: iss.status.name,
    author: iss.author.login,
    assigned_to: iss.assigned_to&.login,
    subject: iss.subject,
    custom_fields: cf_map
  }
end

result = {
  app_title: Setting.app_title,
  default_language: Setting.default_language,
  admin_api_key: admin_api_key,
  users: users_out,
  projects: projects_out,
  trackers: oa_trackers.map { |t| { id: t.id, name: t.name } },
  statuses: all_oa_statuses.map { |s| { id: s.id, name: s.name, is_closed: s.is_closed } },
  custom_fields: [cf_flow_no, cf_cust_short, cf_stay_hours, cf_tapd_id].map { |cf| { id: cf.id, name: cf.name, format: cf.field_format } },
  issues: issues_out
}

puts 'RESULT_JSON=' + JSON.generate(result)
