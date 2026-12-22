import {
  CheckCircleOutlined,
  CloudServerOutlined,
  KeyOutlined,
  PlusOutlined,
  ProjectOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  TeamOutlined,
  UserOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Col,
  Empty,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Row,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Typography,
} from "antd";
import { useEffect, useMemo, useState } from "react";
import ProjectConfig from "./ProjectConfig";
import PromptEngineering from "./PromptEngineering";
import { useAuthActions, useSessionUser } from "./auth-context";
import type {
  AccessUserSummary,
  AuditEventRecord,
  ProjectMemberRole,
  ProjectRecord,
  ReasoningEffort,
  SystemRuntimeInfo,
  SystemSettingsRecord,
  UserRole,
  UserStatus,
} from "./types";

const { Paragraph, Text, Title } = Typography;

export type SettingsSectionKey = "projects" | "members" | "system" | "account" | "ai-engineering";

type DependencyService = {
  id: string;
  name: string;
  required: boolean;
  status: "ready" | "configured" | "degraded" | "unavailable";
  latencyMs?: number;
  httpStatus?: number;
  error?: string;
};

type DependencyHealth = {
  ok: boolean;
  checkedAt: string;
  services: DependencyService[];
};

const MODEL_PRESETS = [
  { id: "gpt-6.2-sol", label: "gpt-6.2-sol (OpenAI)" },
  { id: "gemini-4-neon", label: "gemini-4-neon (Google)" },
  { id: "gemini-4-argon", label: "gemini-4-argon (Google)" },
  { id: "gemini-3.8-flash", label: "gemini-3.8-flash (Google)" },
] as const;

const globalRoleLabels: Record<UserRole, string> = {
  admin: "全站管理员",
  product_owner: "产品负责人",
  approver: "质量审批人",
  tester: "测试工程师",
  viewer: "只读成员",
};

const userStatusLabels: Record<UserStatus, { label: string; dot: "ok" | "warn" | "danger" }> = {
  active: { label: "已启用", dot: "ok" },
  pending: { label: "待审核", dot: "warn" },
  disabled: { label: "已停用", dot: "danger" },
};

const projectRoleLabels: Record<ProjectMemberRole, string> = {
  owner: "项目负责人",
  product_owner: "产品负责人",
  approver: "审批人",
  tester: "测试工程师",
  viewer: "只读成员",
};

async function readJson<T>(response: Response): Promise<T> {
  const payload = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? `请求失败（HTTP ${response.status}）`);
  return payload;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function SettingsCenter({
  section,
  onSectionChange,
  selectedProjectId,
  onProjectsChanged,
  onSystemSettingsChanged,
}: {
  section: SettingsSectionKey;
  onSectionChange: (next: SettingsSectionKey) => void;
  selectedProjectId?: string;
  onProjectsChanged?: () => void;
  onSystemSettingsChanged?: (settings: SystemSettingsRecord) => void;
}) {
  const { message } = AntdApp.useApp();
  const user = useSessionUser();
  const { refreshSession } = useAuthActions();
  const isAdmin = user?.role === "admin";

  const [settings, setSettings] = useState<SystemSettingsRecord | null>(null);
  const [runtime, setRuntime] = useState<SystemRuntimeInfo | null>(null);
  const [health, setHealth] = useState<DependencyHealth | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);

  const [users, setUsers] = useState<AccessUserSummary[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditEventRecord[]>([]);
  const [auditOutcomeFilter, setAuditOutcomeFilter] = useState<"all" | "allowed" | "denied">("all");
  const [membersViewTab, setMembersViewTab] = useState<"users" | "audit">("users");
  const [userStatusFilter, setUserStatusFilter] = useState<"all" | UserStatus>("all");
  const [userSearch, setUserSearch] = useState("");

  const [loadingSettings, setLoadingSettings] = useState(true);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const [createUserOpen, setCreateUserOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<AccessUserSummary | null>(null);
  const [resetPasswordUser, setResetPasswordUser] = useState<AccessUserSummary | null>(null);

  const [systemForm] = Form.useForm<{
    registrationEnabled: boolean;
    registrationApprovalRequired: boolean;
    defaultNewUserRole: "product_owner" | "tester" | "approver" | "viewer";
    defaultModel: string;
    stage1ReasoningEffort: ReasoningEffort;
    stage2ReasoningEffort: ReasoningEffort;
    maxUploadFiles: number;
    maxUploadFileMb: number;
  }>();
  const [profileForm] = Form.useForm<{ displayName: string; email: string }>();
  const [passwordForm] = Form.useForm<{ currentPassword: string; newPassword: string; confirmPassword: string }>();
  const [createUserForm] = Form.useForm<{
    username: string;
    displayName: string;
    email?: string;
    password: string;
    role: UserRole;
    projectIds?: string[];
    projectRole?: ProjectMemberRole;
  }>();
  const [editUserForm] = Form.useForm<{
    displayName: string;
    email?: string;
    role: UserRole;
    status: UserStatus;
    projectIds?: string[];
    projectRole?: ProjectMemberRole;
  }>();
  const [resetPasswordForm] = Form.useForm<{ newPassword: string }>();

  useEffect(() => {
    if (section === "account" && user) {
      profileForm.setFieldsValue({
        displayName: user.displayName,
        email: user.email ?? "",
      });
    }
  }, [section, user, profileForm]);

  useEffect(() => {
    if (section === "system" && settings) {
      systemForm.setFieldsValue({
        registrationEnabled: settings.registrationEnabled,
        registrationApprovalRequired: settings.registrationApprovalRequired,
        defaultNewUserRole: settings.defaultNewUserRole,
        defaultModel: settings.defaultModel,
        stage1ReasoningEffort: settings.stage1ReasoningEffort,
        stage2ReasoningEffort: settings.stage2ReasoningEffort,
        maxUploadFiles: settings.maxUploadFiles,
        maxUploadFileMb: settings.maxUploadFileMb,
      });
    }
  }, [section, settings, systemForm]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetch("/api/system-settings", { cache: "no-store" })
        .then((r) => readJson<{ settings: SystemSettingsRecord; runtime: SystemRuntimeInfo }>(r))
        .catch(() => null),
      fetch("/api/health/dependencies", { cache: "no-store" })
        .then((r) => readJson<DependencyHealth>(r))
        .catch(() => null),
      fetch("/api/projects", { cache: "no-store" })
        .then((r) => readJson<ProjectRecord[]>(r))
        .catch(() => []),
    ]).then(([sysData, healthData, projectList]) => {
      if (!active) return;
      if (sysData) {
        setSettings(sysData.settings);
        setRuntime(sysData.runtime);
      }
      if (healthData) setHealth(healthData);
      setProjects(projectList);
      setLoadingSettings(false);
    });
    return () => { active = false; };
  }, [refreshTick]);

  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    const outcomeQuery = auditOutcomeFilter === "all" ? "" : `&outcome=${auditOutcomeFilter}`;
    void Promise.all([
      fetch("/api/admin/users", { cache: "no-store" }).then((r) => readJson<AccessUserSummary[]>(r)).catch(() => []),
      fetch(`/api/admin/audit-events?limit=40${outcomeQuery}`, { cache: "no-store" })
        .then((r) => readJson<{ items: AuditEventRecord[]; total: number }>(r))
        .catch(() => ({ items: [], total: 0 })),
    ]).then(([userList, auditData]) => {
      if (!active) return;
      setUsers(userList);
      setAuditEvents(auditData.items);
      setLoadingMembers(false);
    });
    return () => { active = false; };
  }, [isAdmin, auditOutcomeFilter, refreshTick]);

  const pendingUsersCount = useMemo(
    () => users.filter((item) => item.status === "pending").length,
    [users],
  );

  const filteredUsers = useMemo(() => {
    const keyword = userSearch.trim().toLowerCase();
    return users.filter((item) => {
      if (userStatusFilter !== "all" && item.status !== userStatusFilter) return false;
      if (!keyword) return true;
      return (
        item.username.toLowerCase().includes(keyword)
        || item.displayName.toLowerCase().includes(keyword)
        || item.email.toLowerCase().includes(keyword)
      );
    });
  }, [users, userSearch, userStatusFilter]);

  async function saveSystemSettings() {
    const values = await systemForm.validateFields();
    setSaving(true);
    try {
      const data = await readJson<{ settings: SystemSettingsRecord }>(await fetch("/api/system-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      }));
      setSettings(data.settings);
      onSystemSettingsChanged?.(data.settings);
      message.success("系统配置已保存并立即生效");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "系统配置保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function recheckDependencies() {
    setCheckingHealth(true);
    try {
      const result = await readJson<DependencyHealth>(await fetch("/api/system-settings/check-dependencies", {
        method: "POST",
      }));
      setHealth(result);
      message.success("依赖连通性检测已完成");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "依赖检测失败");
    } finally {
      setCheckingHealth(false);
    }
  }

  async function saveProfile() {
    const values = await profileForm.validateFields();
    setSaving(true);
    try {
      await readJson(await fetch("/api/auth/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      }));
      await refreshSession();
      message.success("个人资料已更新");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "个人资料更新失败");
    } finally {
      setSaving(false);
    }
  }

  async function savePassword() {
    const values = await passwordForm.validateFields();
    setSaving(true);
    try {
      await readJson(await fetch("/api/auth/password", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword: values.currentPassword,
          newPassword: values.newPassword,
        }),
      }));
      passwordForm.resetFields();
      message.success("登录密码已修改");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "修改密码失败");
    } finally {
      setSaving(false);
    }
  }

  async function submitCreateUser() {
    const values = await createUserForm.validateFields();
    setSaving(true);
    try {
      const projectAssignments = (values.projectIds ?? []).map((projectId) => ({
        projectId,
        role: values.projectRole ?? "tester",
      }));
      await readJson(await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: values.username,
          displayName: values.displayName,
          email: values.email ?? "",
          password: values.password,
          role: values.role,
          status: "active",
          projectAssignments,
        }),
      }));
      setCreateUserOpen(false);
      createUserForm.resetFields();
      setLoadingMembers(true);
      setRefreshTick((tick) => tick + 1);
      message.success("新账号已创建");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "创建账号失败");
    } finally {
      setSaving(false);
    }
  }

  function openEditUser(target: AccessUserSummary, approvePreset = false) {
    setEditingUser(target);
    editUserForm.setFieldsValue({
      displayName: target.displayName,
      email: target.email,
      role: target.role,
      status: approvePreset ? "active" : target.status,
      projectIds: [],
      projectRole: target.role === "admin" ? "owner" : target.role,
    });
  }

  async function submitEditUser() {
    if (!editingUser) return;
    const values = await editUserForm.validateFields();
    setSaving(true);
    try {
      const projectAssignments = (values.projectIds ?? []).map((projectId) => ({
        projectId,
        role: values.projectRole ?? "tester",
      }));
      await readJson(await fetch(`/api/admin/users/${editingUser.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          displayName: values.displayName,
          email: values.email ?? "",
          role: values.role,
          status: values.status,
          ...(projectAssignments.length ? { projectAssignments } : {}),
        }),
      }));
      if (editingUser.id === user?.id) {
        await refreshSession();
      }
      if (projectAssignments.length) {
        onProjectsChanged?.();
      }
      setEditingUser(null);
      setLoadingMembers(true);
      setRefreshTick((tick) => tick + 1);
      message.success("账号权限与状态已更新");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "更新账号失败");
    } finally {
      setSaving(false);
    }
  }

  async function submitResetPassword() {
    if (!resetPasswordUser) return;
    const values = await resetPasswordForm.validateFields();
    setSaving(true);
    try {
      await readJson(await fetch(`/api/admin/users/${resetPasswordUser.id}/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPassword: values.newPassword }),
      }));
      setResetPasswordUser(null);
      resetPasswordForm.resetFields();
      message.success(`已重置 ${resetPasswordUser.displayName} 的登录密码`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : "重置密码失败");
    } finally {
      setSaving(false);
    }
  }

  const navItems: Array<{ key: SettingsSectionKey; label: string; icon: React.ReactNode; badge?: number }> = [
    { key: "projects", label: "项目与环境", icon: <ProjectOutlined /> },
    { key: "members", label: "成员与权限", icon: <TeamOutlined />, badge: isAdmin && pendingUsersCount > 0 ? pendingUsersCount : undefined },
    { key: "system", label: "系统与模型", icon: <SettingOutlined /> },
    { key: "account", label: "个人账号", icon: <UserOutlined /> },
    { key: "ai-engineering", label: "AI 工程配置", icon: <RobotOutlined /> },
  ];

  return (
    <div className="settings-page-wrap">
      <div className="settings-header">
        <div>
          <Title level={2} className="vercel-page-title">设置中心</Title>
          <Text type="secondary">
            统一管理项目与环境、团队成员与权限隔离、默认模型运行参数及个人账号安全
          </Text>
        </div>
      </div>

      <div className="settings-shell">
        <aside className="settings-sidebar" aria-label="设置分组">
          <div className="settings-nav-list">
            {navItems.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`settings-nav-item ${section === item.key ? "is-active" : ""}`}
                onClick={() => onSectionChange(item.key)}
              >
                <span className="settings-nav-icon">{item.icon}</span>
                <span className="settings-nav-label">{item.label}</span>
                {item.badge !== undefined && <span className="settings-nav-badge">{item.badge}</span>}
              </button>
            ))}
          </div>
        </aside>

        <section className="settings-content">
          {section === "projects" && (
            <ProjectConfig
              initialProjectId={selectedProjectId}
              systemDefaultModel={settings?.defaultModel ?? "gpt-6.2-sol"}
              onProjectsChanged={() => {
                setRefreshTick((tick) => tick + 1);
                onProjectsChanged?.();
              }}
            />
          )}

          {section === "members" && (
            <Space direction="vertical" size={16} style={{ width: "100%" }}>
              {!isAdmin ? (
                <Card title="成员与权限说明">
                  <Alert
                    type="info"
                    showIcon
                    icon={<SafetyCertificateOutlined />}
                    message="全站账号管理仅对全站管理员（admin）开放"
                    description="若你是某个项目的负责人（owner），可在左侧「项目与环境」中直接为该项目添加或调整成员角色。"
                  />
                </Card>
              ) : (
                <>
                  {pendingUsersCount > 0 && (
                    <Alert
                      type="warning"
                      showIcon
                      message={`当前有 ${pendingUsersCount} 条自助注册申请等待审核`}
                      description="点击账号行右侧「审核通过」即可激活账号、设置全局角色并一次性分配初始项目。"
                    />
                  )}

                  <Flex justify="space-between" align="center" wrap gap={12}>
                    <div className="asset-filter-bar" style={{ marginBottom: 0 }}>
                      <button
                        type="button"
                        className={`filter-pill ${membersViewTab === "users" ? "filter-pill--active" : ""}`}
                        onClick={() => setMembersViewTab("users")}
                      >
                        团队账号 ({users.length})
                      </button>
                      <button
                        type="button"
                        className={`filter-pill ${membersViewTab === "audit" ? "filter-pill--active" : ""}`}
                        onClick={() => setMembersViewTab("audit")}
                      >
                        安全审计日志 ({auditEvents.length})
                      </button>
                    </div>
                    <Space size={8}>
                      <Button
                        icon={<ReloadOutlined />}
                        loading={loadingMembers}
                        onClick={() => { setLoadingMembers(true); setRefreshTick((tick) => tick + 1); }}
                      >
                        刷新
                      </Button>
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => {
                          setCreateUserOpen(true);
                        }}
                      >
                        新建账号
                      </Button>
                    </Space>
                  </Flex>

                  {membersViewTab === "users" ? (
                    <>
                      <Flex justify="space-between" align="center" wrap gap={10}>
                        <div className="asset-filter-bar" style={{ marginBottom: 0 }}>
                          {(["all", "pending", "active", "disabled"] as const).map((statusKey) => (
                            <button
                              key={statusKey}
                              type="button"
                              className={`filter-pill ${userStatusFilter === statusKey ? "filter-pill--active" : ""}`}
                              onClick={() => setUserStatusFilter(statusKey)}
                            >
                              {statusKey === "all" ? "全部状态" : userStatusLabels[statusKey].label}
                            </button>
                          ))}
                        </div>
                        <Input.Search
                          allowClear
                          placeholder="搜索账号、姓名或邮箱"
                          style={{ width: 240 }}
                          value={userSearch}
                          onChange={(event) => setUserSearch(event.target.value)}
                        />
                      </Flex>

                      {loadingMembers ? (
                        <Flex justify="center" style={{ padding: 48 }}><Spin /></Flex>
                      ) : filteredUsers.length === 0 ? (
                        <div className="geist-list-frame" style={{ padding: 36 }}>
                          <Empty description="没有匹配的账号" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                        </div>
                      ) : (
                        <div className="geist-list-frame">
                          {filteredUsers.map((item) => {
                            const statusMeta = userStatusLabels[item.status];
                            return (
                              <div key={item.id} className="settings-row">
                                <div className="settings-row-main">
                                  <div className="geist-row-title">
                                    {item.displayName} <Text type="secondary" style={{ fontWeight: 400 }}>@{item.username}</Text>
                                  </div>
                                  <div className="geist-row-sub">
                                    {globalRoleLabels[item.role]} · 已加入 {item.projectCount} 个项目
                                    {item.email ? ` · ${item.email}` : ""}
                                    {item.lastLoginAt ? ` · 最近登录 ${formatDateTime(item.lastLoginAt)}` : " · 尚未登录"}
                                  </div>
                                </div>
                                <div className="settings-row-status">
                                  <span className={`geist-dot geist-dot--${statusMeta.dot}`} />
                                  <span>{statusMeta.label}</span>
                                </div>
                                <Space size={6} wrap>
                                  {item.status === "pending" ? (
                                    <Button size="small" type="primary" onClick={() => openEditUser(item, true)}>
                                      审核通过
                                    </Button>
                                  ) : (
                                    <Button size="small" onClick={() => openEditUser(item, false)}>
                                      编辑权限
                                    </Button>
                                  )}
                                  <Button
                                    size="small"
                                    icon={<KeyOutlined />}
                                    onClick={() => {
                                      setResetPasswordUser(item);
                                    }}
                                  >
                                    重置密码
                                  </Button>
                                </Space>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="asset-filter-bar" style={{ marginBottom: 0 }}>
                        {(["all", "allowed", "denied"] as const).map((key) => (
                          <button
                            key={key}
                            type="button"
                            className={`filter-pill ${auditOutcomeFilter === key ? "filter-pill--active" : ""}`}
                            onClick={() => setAuditOutcomeFilter(key)}
                          >
                            {key === "all" ? "全部事件" : key === "allowed" ? "已放行" : "已拒绝"}
                          </button>
                        ))}
                      </div>
                      <div className="geist-list-frame">
                        {auditEvents.length === 0 ? (
                          <div style={{ padding: 36 }}>
                            <Empty description="暂无审计日志" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                          </div>
                        ) : auditEvents.map((event) => (
                          <div key={event.id} className="settings-row">
                            <div className="settings-row-main">
                              <div className="geist-row-title">
                                <Text code>{event.action}</Text> · {event.resourceType}{event.resourceId ? ` (${event.resourceId.slice(0, 8)})` : ""}
                              </div>
                              <div className="geist-row-sub">
                                操作人：{event.displayName || event.username || "匿名/未登录"} · {formatDateTime(event.createdAt)}
                              </div>
                            </div>
                            <div className="settings-row-status">
                              <span className={`geist-dot geist-dot--${event.outcome === "allowed" ? "ok" : "danger"}`} />
                              <span>{event.outcome === "allowed" ? "通过" : event.outcome === "denied" ? "拒绝" : "冲突"}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </Space>
          )}

          {section === "system" && (
            <Space direction="vertical" size={16} style={{ width: "100%" }}>
              <Card
                loading={loadingSettings}
                title={<Space><SettingOutlined />全局运行与注册策略</Space>}
                extra={isAdmin ? (
                  <Button type="primary" loading={saving} onClick={() => void saveSystemSettings()}>
                    保存配置
                  </Button>
                ) : <Tag>只读</Tag>}
              >
                {!isAdmin && (
                  <Alert
                    type="info"
                    showIcon
                    style={{ marginBottom: 16 }}
                    message="系统全局配置仅管理员可修改，当前以只读视图展示生效参数"
                  />
                )}
                <Form form={systemForm} layout="vertical" disabled={!isAdmin}>
                  <Row gutter={[16, 8]}>
                    <Col xs={24} md={8}>
                      <Form.Item name="registrationEnabled" label="开放登录页自助注册" valuePropName="checked">
                        <Switch checkedChildren="开启" unCheckedChildren="关闭" />
                      </Form.Item>
                    </Col>
                    <Col xs={24} md={8}>
                      <Form.Item name="registrationApprovalRequired" label="自助注册需管理员审核" valuePropName="checked">
                        <Switch checkedChildren="需审核" unCheckedChildren="免审直通" />
                      </Form.Item>
                    </Col>
                    <Col xs={24} md={8}>
                      <Form.Item name="defaultNewUserRole" label="新注册账号默认角色">
                        <Select
                          options={[
                            { value: "viewer", label: "只读成员 (viewer)" },
                            { value: "tester", label: "测试工程师 (tester)" },
                            { value: "approver", label: "审批人 (approver)" },
                            { value: "product_owner", label: "产品负责人 (product_owner)" },
                          ]}
                        />
                      </Form.Item>
                    </Col>
                  </Row>

                  <Row gutter={[16, 8]}>
                    <Col xs={24} md={10}>
                      <Form.Item
                        name="defaultModel"
                        label="全局默认模型（支持 OpenAI / Gemini）"
                        rules={[{ required: true, message: "请输入默认模型名称" }]}
                        extra={
                          <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 4 }}>
                            {isAdmin && (
                              <Flex gap={6} wrap>
                                {MODEL_PRESETS.map((preset) => (
                                  <button
                                    key={preset.id}
                                    type="button"
                                    className="filter-pill"
                                    style={{ fontSize: 12, padding: "2px 8px" }}
                                    onClick={() => systemForm.setFieldValue("defaultModel", preset.id)}
                                  >
                                    {preset.id}
                                  </button>
                                ))}
                              </Flex>
                            )}
                            <span>按模型前缀自动路由 OpenAI 或 Google AI Studio；单项目可在「项目与环境」覆盖</span>
                          </Space>
                        }
                      >
                        <Input placeholder="例如 gpt-6.2-sol 或 gemini-4-neon" />
                      </Form.Item>
                    </Col>
                    <Col xs={12} md={7}>
                      <Form.Item
                        name="stage1ReasoningEffort"
                        label="深度分析推理强度"
                        extra="用于需求深度分析与测试策略规划，决定问题挖掘深度（推荐 high）"
                      >
                        <Select
                          options={[
                            { value: "low", label: "low · 轻量快速" },
                            { value: "medium", label: "medium · 均衡" },
                            { value: "high", label: "high · 深度思考（推荐）" },
                          ]}
                        />
                      </Form.Item>
                    </Col>
                    <Col xs={12} md={7}>
                      <Form.Item
                        name="stage2ReasoningEffort"
                        label="结构化与用例展开强度"
                        extra="用于结构化资产提取与并发用例展开（推荐 low，兼顾准确与速度）"
                      >
                        <Select
                          options={[
                            { value: "low", label: "low · 快速稳定（推荐）" },
                            { value: "medium", label: "medium · 均衡" },
                            { value: "high", label: "high · 高强度" },
                          ]}
                        />
                      </Form.Item>
                    </Col>
                  </Row>

                  <Row gutter={[16, 8]}>
                    <Col xs={12} md={8}>
                      <Form.Item name="maxUploadFiles" label="单次需求分析最多附件数（1~16）">
                        <InputNumber min={1} max={16} style={{ width: "100%" }} />
                      </Form.Item>
                    </Col>
                    <Col xs={12} md={8}>
                      <Form.Item name="maxUploadFileMb" label="单文件体积上限 MB（1~50）">
                        <InputNumber min={1} max={50} style={{ width: "100%" }} />
                      </Form.Item>
                    </Col>
                    <Col xs={24} md={8}>
                      <Form.Item label="最近更新">
                        <Text type="secondary">
                          {settings?.updatedAt ? `${settings.updatedBy || "系统"} · ${formatDateTime(settings.updatedAt)}` : "使用系统内置默认值"}
                        </Text>
                      </Form.Item>
                    </Col>
                  </Row>
                </Form>
              </Card>

              <Card
                title={<Space><CloudServerOutlined />运行时环境与依赖连通性诊断</Space>}
                extra={
                  <Button icon={<ReloadOutlined />} loading={checkingHealth} onClick={() => void recheckDependencies()}>
                    重新检测
                  </Button>
                }
              >
                <Alert
                  type="info"
                  showIcon
                  icon={<SafetyCertificateOutlined />}
                  style={{ marginBottom: 16 }}
                  message="凭据安全边界：OPENAI_API_KEY、GEMINI_API_KEY 与数据库密码仅通过宿主机环境变量注入，绝不落盘至业务表或返回浏览器。"
                />

                {runtime && (
                  <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
                    <Col xs={24} sm={12} md={6}>
                      <div className="settings-kv-box">
                        <div className="settings-kv-label">OpenAI API 密钥</div>
                        <div className="settings-kv-value">
                          <span className={`geist-dot geist-dot--${runtime.openaiConfigured ? "ok" : "warn"}`} />
                          {runtime.openaiConfigured ? "已配置（已脱敏）" : "未配置 OPENAI_API_KEY"}
                        </div>
                      </div>
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                      <div className="settings-kv-box">
                        <div className="settings-kv-label">Google AI Studio (Gemini)</div>
                        <div className="settings-kv-value">
                          <span className={`geist-dot geist-dot--${runtime.geminiConfigured ? "ok" : "warn"}`} />
                          {runtime.geminiConfigured ? "已配置（已脱敏）" : "未配置 GEMINI_API_KEY"}
                        </div>
                      </div>
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                      <div className="settings-kv-box">
                        <div className="settings-kv-label">OpenAI / Gemini 网关</div>
                        <div className="settings-kv-value">
                          {runtime.openaiBaseUrl}
                        </div>
                      </div>
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                      <div className="settings-kv-box">
                        <div className="settings-kv-label">PostgreSQL Schema / Node</div>
                        <div className="settings-kv-value">{runtime.businessSchema} · {runtime.nodeVersion}</div>
                      </div>
                    </Col>
                  </Row>
                )}

                {health && (
                  <div className="geist-list-frame">
                    {health.services.map((service) => {
                      const dotTone = service.status === "ready" || service.status === "configured"
                        ? "ok"
                        : service.status === "degraded"
                          ? "warn"
                          : "danger";
                      return (
                        <div key={service.id} className="settings-row">
                          <div className="settings-row-main">
                            <div className="geist-row-title">
                              {service.name} {service.required ? <Tag style={{ marginLeft: 6 }}>必需</Tag> : <Tag style={{ marginLeft: 6 }}>可选</Tag>}
                            </div>
                            <div className="geist-row-sub">
                              {service.error ? service.error : service.latencyMs !== undefined ? `探测耗时 ${service.latencyMs}ms` : "运行配置已就绪"}
                            </div>
                          </div>
                          <div className="settings-row-status">
                            <span className={`geist-dot geist-dot--${dotTone}`} />
                            <span>
                              {service.status === "ready" ? "就绪" : service.status === "configured" ? "已配置" : service.status === "degraded" ? "降级" : "未连接"}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </Card>
            </Space>
          )}

          {section === "account" && (
            <Space direction="vertical" size={16} style={{ width: "100%" }}>
              <Row gutter={[16, 16]}>
                <Col xs={24} lg={12}>
                  <Card title={<Space><UserOutlined />个人资料</Space>}>
                    <Form form={profileForm} layout="vertical" onFinish={() => void saveProfile()}>
                      <Form.Item label="登录账号">
                        <Input value={user?.username ?? ""} disabled />
                      </Form.Item>
                      <Form.Item label="全局角色">
                        <Tag color="blue">{user ? globalRoleLabels[user.role] : "—"}</Tag>
                      </Form.Item>
                      <Form.Item name="displayName" label="显示名称" rules={[{ required: true, min: 2, max: 64, message: "请输入 2-64 位显示名称" }]}>
                        <Input placeholder="用于评审和审批留痕" />
                      </Form.Item>
                      <Form.Item name="email" label="邮箱（可选）" rules={[{ type: "email", message: "请输入正确邮箱格式" }]}>
                        <Input placeholder="name@company.com" />
                      </Form.Item>
                      <Button type="primary" htmlType="submit" loading={saving}>保存资料</Button>
                    </Form>
                  </Card>
                </Col>
                <Col xs={24} lg={12}>
                  <Card title={<Space><KeyOutlined />修改登录密码</Space>}>
                    <Form form={passwordForm} layout="vertical" onFinish={() => void savePassword()}>
                      <Form.Item name="currentPassword" label="当前密码" rules={[{ required: true, message: "请输入当前密码" }]}>
                        <Input.Password autoComplete="current-password" />
                      </Form.Item>
                      <Form.Item
                        name="newPassword"
                        label="新密码"
                        rules={[
                          { required: true, message: "请输入新密码" },
                          {
                            validator: (_, value: string) => {
                              if (!value) return Promise.resolve();
                              if (value.length < 8 || !/[A-Za-z]/.test(value) || !/\d/.test(value)) {
                                return Promise.reject(new Error("至少 8 位，且同时包含字母和数字"));
                              }
                              return Promise.resolve();
                            },
                          },
                        ]}
                      >
                        <Input.Password placeholder="至少 8 位，含字母与数字" autoComplete="new-password" />
                      </Form.Item>
                      <Form.Item
                        name="confirmPassword"
                        label="确认新密码"
                        dependencies={["newPassword"]}
                        rules={[
                          { required: true, message: "请再次输入新密码" },
                          ({ getFieldValue }) => ({
                            validator(_, value: string) {
                              if (!value || getFieldValue("newPassword") === value) return Promise.resolve();
                              return Promise.reject(new Error("两次输入的新密码不一致"));
                            },
                          }),
                        ]}
                      >
                        <Input.Password autoComplete="new-password" />
                      </Form.Item>
                      <Button type="primary" htmlType="submit" loading={saving}>更新密码</Button>
                    </Form>
                  </Card>
                </Col>
              </Row>

              <Card title={<Space><CheckCircleOutlined />我可访问的项目（{projects.length}）</Space>}>
                {projects.length === 0 ? (
                  <Empty description="尚未加入任何项目，请联系管理员或项目负责人分配" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                ) : (
                  <div className="geist-list-frame">
                    {projects.map((project) => (
                      <div key={project.id} className="settings-row">
                        <div className="settings-row-main">
                          <div className="geist-row-title">{project.name}</div>
                          <div className="geist-row-sub">
                            {project.code} · {project.environments.length} 个环境
                            {project.modelOverride?.enabled ? ` · 专属模型 ${project.modelOverride.defaultModel}` : ""}
                          </div>
                        </div>
                        <Tag color="blue">
                          {project.currentUserRole === "admin"
                            ? "全站管理员"
                            : project.currentUserRole
                              ? projectRoleLabels[project.currentUserRole]
                              : "成员"}
                        </Tag>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </Space>
          )}

          {section === "ai-engineering" && <PromptEngineering />}
        </section>
      </div>

      <Modal
        title="新建团队账号"
        open={createUserOpen}
        onCancel={() => setCreateUserOpen(false)}
        onOk={() => void submitCreateUser()}
        confirmLoading={saving}
        okText="创建账号"
        destroyOnHidden
      >
        <Form form={createUserForm} layout="vertical" initialValues={{ role: "tester", projectRole: "tester" }}>
          <Form.Item name="username" label="账号" rules={[{ required: true, pattern: /^[a-zA-Z0-9._-]{3,64}$/, message: "3-64 位字母、数字或 . _ -" }]}>
            <Input placeholder="例如 li.ming" />
          </Form.Item>
          <Form.Item name="displayName" label="显示名称" rules={[{ required: true, min: 2, max: 64 }]}>
            <Input placeholder="例如 李明" />
          </Form.Item>
          <Form.Item name="email" label="邮箱（可选）" rules={[{ type: "email" }]}>
            <Input placeholder="name@company.com" />
          </Form.Item>
          <Form.Item
            name="password"
            label="初始密码"
            rules={[
              { required: true, message: "请设置初始密码" },
              {
                validator: (_, value: string) => {
                  if (!value) return Promise.resolve();
                  if (value.length < 8 || !/[A-Za-z]/.test(value) || !/\d/.test(value)) {
                    return Promise.reject(new Error("至少 8 位，且同时包含字母和数字"));
                  }
                  return Promise.resolve();
                },
              },
            ]}
          >
            <Input.Password placeholder="至少 8 位，含字母与数字" />
          </Form.Item>
          <Form.Item name="role" label="全局角色" rules={[{ required: true }]}>
            <Select options={Object.entries(globalRoleLabels).map(([value, label]) => ({ value, label }))} />
          </Form.Item>
          <Form.Item name="projectIds" label="初始分配项目（可选）">
            <Select
              mode="multiple"
              placeholder="选择该成员可访问的项目"
              options={projects.map((p) => ({ value: p.id, label: `${p.name} (${p.code})` }))}
            />
          </Form.Item>
          <Form.Item name="projectRole" label="所选项目的成员角色">
            <Select options={Object.entries(projectRoleLabels).map(([value, label]) => ({ value, label }))} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={editingUser?.status === "pending" ? `审核注册申请：${editingUser.displayName}` : `编辑账号：${editingUser?.displayName ?? ""}`}
        open={Boolean(editingUser)}
        onCancel={() => setEditingUser(null)}
        onOk={() => void submitEditUser()}
        confirmLoading={saving}
        okText="保存更改"
        destroyOnHidden
      >
        <Form form={editUserForm} layout="vertical">
          <Form.Item name="displayName" label="显示名称" rules={[{ required: true, min: 2, max: 64 }]}>
            <Input />
          </Form.Item>
          <Form.Item name="email" label="邮箱（可选）" rules={[{ type: "email" }]}>
            <Input />
          </Form.Item>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="role" label="全局角色" rules={[{ required: true }]}>
                <Select options={Object.entries(globalRoleLabels).map(([value, label]) => ({ value, label }))} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="status" label="账号状态" rules={[{ required: true }]}>
                <Select
                  options={[
                    { value: "active", label: "已启用（允许登录）" },
                    { value: "pending", label: "待审核" },
                    { value: "disabled", label: "已停用（禁止登录）" },
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="projectIds" label="追加分配项目（可选）">
            <Select
              mode="multiple"
              placeholder="为该账号授予指定项目权限"
              options={projects.map((p) => ({ value: p.id, label: `${p.name} (${p.code})` }))}
            />
          </Form.Item>
          <Form.Item name="projectRole" label="追加项目的成员角色">
            <Select options={Object.entries(projectRoleLabels).map(([value, label]) => ({ value, label }))} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`重置密码：${resetPasswordUser?.displayName ?? ""}`}
        open={Boolean(resetPasswordUser)}
        onCancel={() => setResetPasswordUser(null)}
        onOk={() => void submitResetPassword()}
        confirmLoading={saving}
        okText="确认重置"
        destroyOnHidden
      >
        <Paragraph type="secondary">
          重置后，账号 <Text code>{resetPasswordUser?.username}</Text> 需使用新密码登录。
        </Paragraph>
        <Form form={resetPasswordForm} layout="vertical">
          <Form.Item
            name="newPassword"
            label="新密码"
            rules={[
              { required: true, message: "请输入新密码" },
              {
                validator: (_, value: string) => {
                  if (!value) return Promise.resolve();
                  if (value.length < 8 || !/[A-Za-z]/.test(value) || !/\d/.test(value)) {
                    return Promise.reject(new Error("至少 8 位，且同时包含字母和数字"));
                  }
                  return Promise.resolve();
                },
              },
            ]}
          >
            <Input.Password placeholder="至少 8 位，含字母与数字" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
