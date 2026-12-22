import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CloudUploadOutlined,
  DownOutlined,
  FolderOpenOutlined,
  LogoutOutlined,
  MoonOutlined,
  PaperClipOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SendOutlined,
  SettingOutlined,
  SunOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { Refine } from "@refinedev/core";
import {
  Alert,
  App as AntdApp,
  Avatar,
  Button,
  Card,
  ConfigProvider,
  Drawer,
  Dropdown,
  Empty,
  Flex,
  Input,
  InputNumber,
  Layout,
  Pagination,
  Radio,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  Upload,
  type UploadFile,
} from "antd";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { AnalysisResponse, ProjectModelOverride, RequirementAnalysis, SystemSettingsRecord } from "./types";
import WorkbenchDashboard from "./WorkbenchDashboard";
import type { SettingsSectionKey } from "./SettingsCenter";
import { useAuthActions, useSessionUser } from "./auth-context";
import { useThemeMode } from "./theme-store";
import { buildTestmeshTheme } from "./theme";

const ApiTestingV2Workbench = lazy(() => import("./ApiTestingV2Workbench"));
const UiTesting = lazy(() => import("./UiTesting"));
const AppTesting = lazy(() => import("./AppTesting"));
const PerformanceTesting = lazy(() => import("./PerformanceTesting"));
const SecurityTesting = lazy(() => import("./SecurityTesting"));
const RequirementAnalysisView = lazy(() => import("./RequirementAnalysisView"));
const AiAcceptance = lazy(() => import("./AiAcceptance"));
const QualityManagement = lazy(() => import("./QualityManagement"));
const QualityOverview = lazy(() => import("./QualityOverview"));
const ExecutionCenter = lazy(() => import("./ExecutionCenter"));
const SettingsCenter = lazy(() => import("./SettingsCenter"));
const TestDesignV2Workbench = lazy(() => import("./TestDesignV2Workbench"));

const { Content } = Layout;
const { Title, Text, Paragraph } = Typography;
const { Dragger } = Upload;

const MAX_FILES = 16;
const materialRoles = [
  ["prd", "主需求"], ["policy", "制度或业务规范"], ["runtime_prompt", "运行时提示词"],
  ["openapi", "OpenAPI 接口契约"], ["tool_registry", "工具注册表"], ["contract", "其他技术契约"],
  ["example", "示例"], ["demo_data", "模拟数据"], ["faq", "FAQ"], ["release_note", "版本说明"], ["reference", "参考资料"],
].map(([value, label]) => ({ value, label }));
const MAX_FILE_MB = 8;
const ACCEPT = ".pdf,.txt,.md,.json,.jsonl,.yaml,.yml,.xml,.html,.htm,.png,.jpg,.jpeg,.webp,.tif,.tiff,.bmp,.docx,.odt,.pptx,.xlsx,.ods,.csv";

type PageKey =
  | "dashboard"
  | "chat"
  | "test-design-v2"
  | "project-config"
  | "acceptance"
  | "api"
  | "ui"
  | "executions"
  | "overview"
  | "settings"
  | "app"
  | "performance"
  | "security";

type AnalysisResult = { id: string; analysis: AnalysisResponse };
type AnalysisProject = { id: string; name: string; code: string; modelOverride?: ProjectModelOverride | null };
type AnalysisKnowledgeBinding = { id: string; documentId: string; filename: string; documentStatus: string; chunkCount: number; role: string; authorityStatus?: "reference" | "active" | "scheduled" | "expired" };

type SavedAnalysis = {
  id: string;
  summary: string;
  model: string;
  createdAt: string;
  protocol: "current" | "incompatible";
  status: "candidate" | "reviewing" | "baselined";
  traceProvider: string;
  traceProjectName: string;
  traceId: string;
  traceUrl: string;
  projectId: string;
  reviewSummary: {
    total: number;
    pending: number;
    accepted: number;
    rejected: number;
    merged: number;
  };
};
type SavedAnalysisPage = { items: SavedAnalysis[]; total: number; page: number; pageSize: number };

const primaryNavTabs: Array<{ key: PageKey; label: string }> = [
  { key: "dashboard", label: "工作台" },
  { key: "chat", label: "需求" },
  { key: "test-design-v2", label: "测试设计" },
  { key: "project-config", label: "质量计划" },
  { key: "acceptance", label: "AI 应用测试" },
  { key: "api", label: "API 测试" },
  { key: "ui", label: "Web 测试" },
  { key: "executions", label: "TestRun" },
  { key: "overview", label: "质量报告" },
  { key: "settings", label: "设置" },
];

const moreNavItems: Array<{ key: PageKey; label: string }> = [
  { key: "app", label: "移动端测试" },
  { key: "performance", label: "性能测试" },
  { key: "security", label: "安全测试" },
];

function fileObject(file: UploadFile): File | undefined {
  return file.originFileObj;
}

const analysisStatusLabels: Record<SavedAnalysis["status"], { label: string; tone: "ok" | "warn" | "info" }> = {
  candidate: { label: "AI 分析完成", tone: "warn" },
  reviewing: { label: "澄清中", tone: "info" },
  baselined: { label: "已基线", tone: "ok" },
};

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`;
}

function AnalysisView({ response, onReviewSaved }: { response: AnalysisResponse; onReviewSaved: () => Promise<void> }) {
  return <RequirementAnalysisView response={response} onReviewSaved={onReviewSaved} />;
}

function UploadPanel({
  title,
  description,
  icon,
  files,
  onChange,
  remaining,
  maxFileMb,
  onRoleChange,
  roles,
  defaultRole,
  priorities,
  onPriorityChange,
}: {
  title: string;
  description: string;
  icon: React.ReactNode;
  files: UploadFile[];
  onChange: (files: UploadFile[]) => void;
  remaining: number;
  maxFileMb: number;
  onRoleChange: (id: string, role: string) => void;
  roles: Record<string, string>;
  defaultRole: string;
  priorities: Record<string, number | null>;
  onPriorityChange: (id: string, priority: number | null) => void;
}) {
  return (
    <Card className="upload-card" size="small">
      <Flex gap={10} align="center" className="upload-heading">
        <Avatar size={34} icon={icon} className="soft-avatar" />
        <div>
          <Text strong>{title}</Text>
          <div>
            <Text type="secondary" className="upload-description">
              {description}
            </Text>
          </div>
        </div>
      </Flex>
      <Dragger
        accept={ACCEPT}
        multiple
        fileList={files}
        disabled={remaining <= 0}
        beforeUpload={(file) => {
          if (file.size > maxFileMb * 1024 * 1024) {
            return Upload.LIST_IGNORE;
          }
          return false;
        }}
        onChange={({ fileList }) => {
          const added = fileList.slice(0, files.length + remaining);
          onChange(added);
        }}
      >
        <p className="ant-upload-drag-icon">
          <CloudUploadOutlined />
        </p>
        <p className="ant-upload-text">点击或拖拽上传</p>
        <p className="ant-upload-hint">
          支持 PDF、DOCX、PPTX、XLSX、PNG、JPG、WEBP、Markdown、JSON 等，单个 ≤ {maxFileMb}MB
        </p>
      </Dragger>
      {files.length > 0 && (
        <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 10 }}>
          {files.map((file) => (
            <Flex key={file.uid} gap={8} align="center" justify="space-between" wrap>
              <Text ellipsis style={{ maxWidth: 160 }}>{file.name}</Text>
              <Space size={6}>
                <Select
                  size="small"
                  aria-label={`${file.name} 资料角色`}
                  value={roles[file.uid] ?? defaultRole}
                  options={materialRoles}
                  onChange={(value) => onRoleChange(file.uid, value)}
                  style={{ width: 146 }}
                />
                <InputNumber
                  size="small"
                  min={1}
                  max={99}
                  placeholder="优先级"
                  value={priorities[file.uid] ?? null}
                  onChange={(value) => onPriorityChange(file.uid, value)}
                  style={{ width: 74 }}
                />
              </Space>
            </Flex>
          ))}
        </Space>
      )}
    </Card>
  );
}

function AnalysisElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return <span aria-live="off">{Math.floor(seconds / 60)} 分 {String(seconds % 60).padStart(2, "0")} 秒</span>;
}

const VALID_PAGE_KEYS: ReadonlySet<PageKey> = new Set([
  "dashboard", "chat", "test-design-v2", "project-config", "acceptance",
  "api", "ui", "executions", "overview", "settings", "app", "performance", "security",
]);
const VALID_SETTINGS_SECTIONS: ReadonlySet<SettingsSectionKey> = new Set([
  "projects", "members", "system", "account", "ai-engineering",
]);

function readRouteStateFromUrl(): {
  page: PageKey;
  section: SettingsSectionKey;
  projectId: string;
  analysisId?: string;
} {
  try {
    const params = new URLSearchParams(window.location.search);
    const rawPage = params.get("page") as PageKey | null;
    const rawSection = params.get("section") as SettingsSectionKey | null;
    const rawProject = params.get("project")?.trim() || "";
    const rawAnalysis = params.get("analysis")?.trim() || undefined;
    return {
      page: rawPage && VALID_PAGE_KEYS.has(rawPage) ? rawPage : "dashboard",
      section: rawSection && VALID_SETTINGS_SECTIONS.has(rawSection) ? rawSection : "projects",
      projectId: rawProject,
      analysisId: rawAnalysis,
    };
  } catch {
    return { page: "dashboard", section: "projects", projectId: "" };
  }
}

function Workbench() {
  const { message: toast } = AntdApp.useApp();
  const user = useSessionUser();
  const { logout } = useAuthActions();
  const { mode, toggleMode } = useThemeMode();

  const initialRoute = useMemo(() => readRouteStateFromUrl(), []);
  const [activePage, setActivePage] = useState<PageKey>(initialRoute.page);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionKey>(initialRoute.section);
  const [systemSettings, setSystemSettings] = useState<SystemSettingsRecord | null>(null);
  const [projectsReloadTick, setProjectsReloadTick] = useState(0);
  const [attachments, setAttachments] = useState<UploadFile[]>([]);
  const [knowledge, setKnowledge] = useState<UploadFile[]>([]);
  const [sourceRoles, setSourceRoles] = useState<Record<string, string>>({});
  const [sourcePriorities, setSourcePriorities] = useState<Record<string, number | null>>({});
  const [resumeId, setResumeId] = useState("");
  const editSourceRole = (uid: string, role: string) => setSourceRoles((previous) => ({ ...previous, [uid]: role }));
  const editSourcePriority = (uid: string, priority: number | null) => setSourcePriorities((previous) => ({ ...previous, [uid]: priority }));
  const [analyses, setAnalyses] = useState<AnalysisResult[]>([]);
  const [savedAnalyses, setSavedAnalyses] = useState<SavedAnalysis[]>([]);
  const [savedAnalysisTotal, setSavedAnalysisTotal] = useState(0);
  const [savedAnalysisPage, setSavedAnalysisPage] = useState(1);
  const [savedAnalysisSearch, setSavedAnalysisSearch] = useState("");
  const [savedAnalysisStatus, setSavedAnalysisStatus] = useState<SavedAnalysis["status"] | "">("");
  const [newAnalysisOpen, setNewAnalysisOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [selectedAnalysisId, setSelectedAnalysisId] = useState<string | undefined>(initialRoute.analysisId);
  const [openingAnalysisId, setOpeningAnalysisId] = useState<string>();
  const [savedAnalysisError, setSavedAnalysisError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [analysisStartedAt, setAnalysisStartedAt] = useState<number>();
  const [error, setError] = useState<string>();
  const [sourceMode, setSourceMode] = useState<"manual" | "feishu_simulated">("manual");
  const [projects, setProjects] = useState<AnalysisProject[]>([]);
  const [projectId, setProjectId] = useState(initialRoute.projectId);
  const [knowledgeBindings, setKnowledgeBindings] = useState<AnalysisKnowledgeBinding[]>([]);

  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (activePage === "dashboard") {
        url.searchParams.delete("page");
      } else {
        url.searchParams.set("page", activePage);
      }
      if (activePage === "settings") {
        url.searchParams.set("section", settingsSection);
      } else {
        url.searchParams.delete("section");
      }
      if (projectId) {
        url.searchParams.set("project", projectId);
      } else {
        url.searchParams.delete("project");
      }
      if (activePage === "chat" && selectedAnalysisId) {
        url.searchParams.set("analysis", selectedAnalysisId);
      } else {
        url.searchParams.delete("analysis");
      }
      const nextRelative = `${url.pathname}${url.search}${url.hash}`;
      const currentRelative = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextRelative !== currentRelative) {
        window.history.replaceState(null, "", nextRelative);
      }
    } catch {
      // Ignore history API errors in non-browser test environments
    }
  }, [activePage, settingsSection, projectId, selectedAnalysisId]);

  useEffect(() => {
    const initialId = initialRoute.analysisId;
    if (!initialId || initialRoute.page !== "chat") return;
    let active = true;
    void fetch(`/api/analyses/${encodeURIComponent(initialId)}`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        return response.json() as Promise<RequirementAnalysis>;
      })
      .then((doc) => {
        if (!active || !doc) return;
        setAnalyses([{
          id: initialId,
          analysis: {
            analysisId: initialId,
            result: doc,
            model: "",
            sources: [],
          },
        }]);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [initialRoute]);

  useEffect(() => {
    const navigate = (event: Event) => {
      const page = (event as CustomEvent<string>).detail;
      if (page === "prompt-engineering") {
        setSettingsSection("ai-engineering");
        setActivePage("settings");
        return;
      }
      if (page === "test-design") {
        setActivePage("test-design-v2");
        return;
      }
      const normalized = page === "quality" ? "acceptance" : page;
      if (["dashboard", "overview", "chat", "test-design-v2", "acceptance", "executions", "settings", "project-config", "api", "ui", "app", "performance", "security"].includes(normalized)) {
        setActivePage(normalized as PageKey);
      }
    };
    window.addEventListener("testmesh:navigate", navigate);
    return () => window.removeEventListener("testmesh:navigate", navigate);
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetch("/api/projects", { cache: "no-store" })
        .then((reply) => reply.ok ? reply.json() as Promise<AnalysisProject[]> : [])
        .catch(() => []),
      fetch("/api/system-settings", { cache: "no-store" })
        .then((reply) => reply.ok ? reply.json() as Promise<{ settings: SystemSettingsRecord }> : null)
        .catch(() => null),
    ]).then(([rows, sysPayload]) => {
      if (!active) return;
      setProjects(rows);
      setProjectId((current) => (current && rows.some((item) => item.id === current)) ? current : rows[0]?.id || "");
      if (sysPayload?.settings) setSystemSettings(sysPayload.settings);
    });
    return () => { active = false; };
  }, [projectsReloadTick]);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    void fetch(`/api/projects/${encodeURIComponent(projectId)}/knowledge-bindings`, { cache: "no-store" })
      .then((reply) => reply.ok ? reply.json() as Promise<AnalysisKnowledgeBinding[]> : [])
      .then((items) => { if (active) setKnowledgeBindings(items); })
      .catch(() => {});
    return () => { active = false; };
  }, [projectId]);

  const totalFiles = attachments.length + knowledge.length;
  const maxUploadFiles = systemSettings?.maxUploadFiles ?? MAX_FILES;
  const maxUploadFileMb = systemSettings?.maxUploadFileMb ?? MAX_FILE_MB;
  const remaining = Math.max(0, maxUploadFiles - totalFiles);
  const availableKnowledge = new Map<string, AnalysisKnowledgeBinding>();
  for (const item of knowledgeBindings) {
    if (item.documentStatus !== "indexed") continue;
    const key = item.documentId || item.id;
    const existing = availableKnowledge.get(key);
    if (!existing || (existing.authorityStatus ?? "reference") === "reference") availableKnowledge.set(key, item);
  }
  const activeKnowledge = [...availableKnowledge.values()].filter((item) => item.authorityStatus === "active");
  const referenceKnowledge = [...availableKnowledge.values()].filter((item) => !item.authorityStatus || item.authorityStatus === "reference");
  const projectOptions = projects.map((item) => ({ value: item.id, label: `${item.name} (${item.code})` }));
  const selectedProject = useMemo(() => projects.find((item) => item.id === projectId), [projects, projectId]);

  function changeProject(value: string) {
    if (value === projectId) return;
    setProjectId(value);
    setKnowledgeBindings([]);
    setAnalyses([]);
    setSavedAnalyses([]);
    setSavedAnalysisTotal(0);
    setSelectedAnalysisId(undefined);
    setSavedAnalysisError(undefined);
    setError(undefined);
    setSavedAnalysisSearch("");
    setSavedAnalysisStatus("");
    setSavedAnalysisPage(1);
  }

  const loadSavedAnalyses = useCallback(async (options?: { page?: number; search?: string; status?: SavedAnalysis["status"] | "" }) => {
    const page = options?.page ?? savedAnalysisPage;
    const search = options?.search ?? savedAnalysisSearch;
    const status = options?.status ?? savedAnalysisStatus;
    const params = new URLSearchParams({ page: String(page), pageSize: "10" });
    if (projectId) params.set("projectId", projectId);
    if (search.trim()) params.set("search", search.trim());
    if (status) params.set("status", status);
    setHistoryLoading(true);
    try {
      const response = await fetch(`/api/analyses?${params}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`刷新已保存报告失败（HTTP ${response.status}）`);
      const result = (await response.json()) as SavedAnalysisPage;
      setSavedAnalyses(result.items);
      setSavedAnalysisTotal(result.total);
      setSavedAnalysisPage(result.page);
    } finally {
      setHistoryLoading(false);
    }
  }, [projectId, savedAnalysisPage, savedAnalysisSearch, savedAnalysisStatus]);

  const refreshSavedAnalyses = useCallback(async () => {
    try {
      await loadSavedAnalyses();
    } finally {
      setHistoryLoading(false);
    }
  }, [loadSavedAnalyses]);

  useEffect(() => {
    if (!projectId) return;
    const params = new URLSearchParams({ page: "1", pageSize: "10", projectId });
    void fetch(`/api/analyses?${params}`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`读取已保存报告失败（HTTP ${response.status}）`);
        return response.json() as Promise<SavedAnalysisPage>;
      })
      .then((result) => {
        setSavedAnalyses(result.items);
        setSavedAnalysisTotal(result.total);
        setSavedAnalysisPage(result.page);
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : "读取已保存报告失败"));
  }, [projectId]);

  async function openSavedAnalysis(item: SavedAnalysis) {
    if (loading || openingAnalysisId) return;
    if (item.projectId && item.projectId !== projectId) {
      setProjectId(item.projectId);
    }
    setActivePage("chat");
    setSelectedAnalysisId(item.id);
    setAnalyses([]);
    setError(undefined);
    setSavedAnalysisError(undefined);
    if (item.protocol === "incompatible") {
      setSavedAnalysisError("这份报告生成于需求分析协议升级前，原始结果仍然保留，但不能按当前 Schema 展示。请使用原始资料按新协议重新分析。");
      return;
    }
    setOpeningAnalysisId(item.id);
    try {
      const response = await fetch(`/api/analyses/${encodeURIComponent(item.id)}`);
      const body = (await response.json()) as RequirementAnalysis | { error?: string };
      if (!response.ok) throw new Error("error" in body && body.error ? body.error : `读取报告失败（HTTP ${response.status}）`);
      const analysis: AnalysisResponse = {
        analysisId: item.id,
        result: body as RequirementAnalysis,
        model: item.model,
        sources: [],
        observability: item.traceProvider === "phoenix" && item.traceId ? {
          provider: "phoenix",
          projectName: item.traceProjectName,
          traceId: item.traceId,
          traceUrl: item.traceUrl,
        } : undefined,
      };
      setAnalyses([{ id: item.id, analysis }]);
    } catch (caught) {
      setSavedAnalysisError(caught instanceof Error ? caught.message : "读取报告失败");
    } finally {
      setOpeningAnalysisId(undefined);
    }
  }

  async function submit() {
    if (loading || openingAnalysisId) return;
    if (!projectId) {
      toast.warning("请先选择需求所属项目");
      return;
    }
    if (sourceMode === "manual" && attachments.length === 0) {
      toast.warning("请至少上传一份 PRD、文档或图片");
      return;
    }

    const runId = resumeId.trim() || crypto.randomUUID();
    const resume = String(Boolean(resumeId.trim()));
    const formData = new FormData();
    formData.append("runId", runId);
    formData.append("resume", resume);
    if (projectId) formData.append("projectId", projectId);
    for (const file of attachments) {
      const nativeFile = fileObject(file);
      if (nativeFile) {
        formData.append("attachments", nativeFile, file.name);
        formData.append("attachmentRoles", sourceRoles[file.uid] ?? "prd");
        formData.append("attachmentPriorities", String(sourcePriorities[file.uid] ?? ""));
      }
    }
    for (const file of knowledge) {
      const nativeFile = fileObject(file);
      if (nativeFile) {
        formData.append("knowledge", nativeFile, file.name);
        formData.append("knowledgeRoles", sourceRoles[file.uid] ?? "reference");
        formData.append("knowledgePriorities", String(sourcePriorities[file.uid] ?? ""));
      }
    }

    setActivePage("chat");
    setSavedAnalysisError(undefined);
    setNewAnalysisOpen(false);
    setAnalyses([]);
    setOpeningAnalysisId(undefined);
    setSelectedAnalysisId(undefined);
    setLoading(true);
    setAnalysisStartedAt(Date.now());
    setResumeId(runId);
    setError(undefined);

    try {
      const response = sourceMode === "manual"
        ? await fetch("/api/analyze", { method: "POST", body: formData })
        : await fetch("/api/analyze/feishu-simulated", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId, resume, projectId: projectId || undefined }),
        });
      const body = (await response.json()) as AnalysisResponse | { error?: string };
      if (!response.ok) {
        throw new Error("error" in body && body.error ? body.error : `请求失败（HTTP ${response.status}）`);
      }
      const analysis = body as AnalysisResponse;
      setResumeId("");
      setAttachments([]);
      setKnowledge([]);
      setAnalyses([{ id: crypto.randomUUID(), analysis }]);
      setSelectedAnalysisId(analysis.analysisId);
      setSavedAnalysisPage(1);
      setSavedAnalysisSearch("");
      setSavedAnalysisStatus("");
      void loadSavedAnalyses({ page: 1, search: "", status: "" }).catch((caught) => setError(caught instanceof Error ? caught.message : "刷新已保存报告失败"));
      toast.success("需求分析完成，报告已保存到所属项目");
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : "未知错误";
      setResumeId(runId);
      setError(`${detail} · 运行编号 ${runId}`);
      toast.error("分析失败，已停在失败点");
    } finally {
      setLoading(false);
    }
  }

  const isMoreActive = moreNavItems.some((item) => item.key === activePage);
  const activeMoreLabel = moreNavItems.find((item) => item.key === activePage)?.label;
  const showingReport = analyses.length > 0 || loading || Boolean(openingAnalysisId) || Boolean(savedAnalysisError);
  const userInitial = (user?.displayName || user?.username || "A").slice(0, 1).toUpperCase();

  return (
    <Refine
      options={{
        disableTelemetry: true,
        syncWithLocation: false,
        warnWhenUnsavedChanges: false,
      }}
    >
      <div className="vercel-app-shell">
        {/* Vercel Two-Tier Sticky Top Navigation */}
        <header className="vercel-topnav">
          {/* Tier 1: Brand / Project Switcher / Utilities */}
          <div className="vercel-topnav-row1">
            <div className="vercel-topnav-left">
              <button type="button" className="vercel-brand-btn" onClick={() => setActivePage("dashboard")}>
                <span className="vercel-mark" aria-hidden="true">
                  <svg width="16" height="14" viewBox="0 0 76 65" fill="currentColor"><path d="M37.5274 0L75.0548 65H0L37.5274 0Z" /></svg>
                </span>
                <span className="vercel-brand-text">TestMesh</span>
              </button>
              <span className="vercel-slash" aria-hidden="true">/</span>
              <span className="vercel-tier-pill">AI QA</span>
              {projects.length > 0 && (
                <>
                  <span className="vercel-slash" aria-hidden="true">/</span>
                  <Select
                    aria-label="全局项目切换"
                    variant="borderless"
                    className="vercel-project-select"
                    value={projectId || undefined}
                    placeholder="选择项目"
                    onChange={changeProject}
                    options={projects.map((item) => ({ value: item.id, label: item.name }))}
                    popupMatchSelectWidth={false}
                  />
                </>
              )}
            </div>

            <div className="vercel-topnav-right">
              {loading && activePage !== "chat" && analysisStartedAt !== undefined && (
                <Button size="small" onClick={() => setActivePage("chat")}>
                  分析中 · <AnalysisElapsed startedAt={analysisStartedAt} />
                </Button>
              )}
              <Tooltip title={mode === "dark" ? "切换浅色模式" : "切换 Vercel 暗黑模式"}>
                <Button
                  size="small"
                  className="vercel-icon-btn"
                  aria-label="切换深浅色主题"
                  icon={mode === "dark" ? <SunOutlined /> : <MoonOutlined />}
                  onClick={toggleMode}
                />
              </Tooltip>
              {user && (
                <Dropdown
                  trigger={["click"]}
                  menu={{
                    items: [
                      {
                        key: "account",
                        icon: <UserOutlined />,
                        label: "个人账号与密码",
                        onClick: () => {
                          setSettingsSection("account");
                          setActivePage("settings");
                        },
                      },
                      {
                        key: "system",
                        icon: <SettingOutlined />,
                        label: user.role === "admin" ? "成员与系统设置" : "项目与系统设置",
                        onClick: () => {
                          setSettingsSection(user.role === "admin" ? "members" : "projects");
                          setActivePage("settings");
                        },
                      },
                      { type: "divider" },
                      {
                        key: "logout",
                        icon: <LogoutOutlined />,
                        danger: true,
                        label: "退出登录",
                        onClick: () => void logout(),
                      },
                    ],
                  }}
                >
                  <button type="button" className="vercel-user-group vercel-user-trigger" aria-label="账号菜单">
                    <span className="vercel-user-avatar" aria-hidden="true">{userInitial}</span>
                    <span className="vercel-user-name">{user.displayName}</span>
                    <DownOutlined style={{ fontSize: 10, color: "var(--tm-text-tertiary)" }} />
                  </button>
                </Dropdown>
              )}
            </div>
          </div>

          {/* Tier 2: Horizontal Navigation Tabs with 2px Pure White Underline */}
          <nav className="vercel-topnav-row2" aria-label="主导航">
            {primaryNavTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`vercel-nav-tab${activePage === tab.key ? " vercel-nav-tab--active" : ""}`}
                onClick={() => {
                  setActivePage(tab.key);
                  if (tab.key === "chat" && analyses.length > 0 && !loading) {
                    // Keep open report when returning to chat; user can click back to list anytime
                  }
                }}
              >
                {tab.label}
              </button>
            ))}
            <Dropdown
              menu={{
                selectedKeys: isMoreActive ? [activePage] : [],
                items: moreNavItems.map((item) => ({ key: item.key, label: item.label })),
                onClick: ({ key }) => setActivePage(key as PageKey),
              }}
              trigger={["click"]}
            >
              <button type="button" className={`vercel-nav-tab${isMoreActive ? " vercel-nav-tab--active" : ""}`}>
                {activeMoreLabel ?? "更多"} <DownOutlined style={{ fontSize: 10, marginLeft: 3 }} />
              </button>
            </Dropdown>
          </nav>
        </header>

        {/* Main Full-Width Scrollable Viewport */}
        <Content className="vercel-main-viewport">
          <Suspense fallback={<Flex justify="center" align="center" style={{ minHeight: 320 }}><Spin size="large" /></Flex>}>
          {activePage === "dashboard" ? (
            <WorkbenchDashboard
              projectId={projectId}
              projectName={selectedProject?.name}
              onNavigate={(page) => setActivePage(page)}
              onOpenAnalysis={(item) => void openSavedAnalysis(item)}
              onStartNewAnalysis={() => {
                setActivePage("chat");
                setNewAnalysisOpen(true);
              }}
            />
          ) : activePage === "overview" ? (
            <div className="vercel-subpage-wrap"><QualityOverview /></div>
          ) : activePage === "chat" ? (
            <div className="vercel-page">
              {!showingReport ? (
                <>
                  {/* Vercel Deployments-Style Requirement Analysis Directory */}
                  <div className="vercel-hero-band">
                    <div className="vercel-container">
                      <Flex justify="space-between" align="center" gap={16} wrap>
                        <div>
                          <h1 className="vercel-page-title">需求分析</h1>
                          <Text type="secondary" className="vercel-page-subtitle">
                            {selectedProject ? `${selectedProject.name} (${selectedProject.code}) · 共 ${savedAnalysisTotal} 份分析记录` : "选择项目查看或发起可追溯的多模态需求分析"}
                          </Text>
                        </div>
                        <Button
                          type="primary"
                          icon={<PlusOutlined />}
                          disabled={loading || Boolean(openingAnalysisId)}
                          onClick={() => setNewAnalysisOpen(true)}
                        >
                          新建需求分析
                        </Button>
                      </Flex>
                    </div>
                  </div>

                  <div className="vercel-container vercel-main-stack">
                    {error && (
                      <Alert
                        type="error"
                        showIcon
                        message="分析失败，流程已停止"
                        description={error}
                        action={<Button size="small" onClick={() => setNewAnalysisOpen(true)}>打开恢复选项</Button>}
                      />
                    )}

                    {/* Filter Toolbar (Exact Vercel Deployments rhythm) */}
                    <Flex gap={10} wrap align="center" className="geist-section-toolbar">
                      <Input.Search
                        allowClear
                        prefix={<SearchOutlined />}
                        placeholder="搜索报告摘要..."
                        value={savedAnalysisSearch}
                        onChange={(event) => setSavedAnalysisSearch(event.target.value)}
                        onSearch={(value) => { setSavedAnalysisSearch(value); void loadSavedAnalyses({ page: 1, search: value }); }}
                        style={{ flex: "1 1 280px", maxWidth: 400 }}
                      />
                      <Select
                        aria-label="需求列表所属项目"
                        value={projectId || undefined}
                        placeholder="选择项目查看报告"
                        style={{ minWidth: 220 }}
                        disabled={loading || Boolean(openingAnalysisId)}
                        onChange={changeProject}
                        options={projectOptions}
                      />
                      <Select
                        value={savedAnalysisStatus || undefined}
                        allowClear
                        placeholder="全部状态"
                        style={{ width: 150 }}
                        options={Object.entries(analysisStatusLabels).map(([value, item]) => ({ value, label: item.label }))}
                        onChange={(value) => {
                          const status = (value ?? "") as SavedAnalysis["status"] | "";
                          setSavedAnalysisStatus(status);
                          void loadSavedAnalyses({ page: 1, status });
                        }}
                      />
                    </Flex>

                    {/* Unified Bordered Deployments-Style Analysis List */}
                    <div className="geist-list-frame">
                      <div className="geist-list-header">
                        <span>分析记录</span>
                        <span className="tabular-nums">{savedAnalysisTotal} 份</span>
                      </div>
                      {!projectId ? (
                        <div className="geist-list-empty">
                          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请先选择项目以查看需求分析记录" />
                        </div>
                      ) : historyLoading && savedAnalyses.length === 0 ? (
                        <div className="geist-list-empty"><Spin /></div>
                      ) : savedAnalyses.length === 0 ? (
                        <div className="geist-list-empty">
                          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前项目暂无需求分析，点击右上角「新建需求分析」开始" />
                        </div>
                      ) : (
                        savedAnalyses.map((item) => {
                          const st = analysisStatusLabels[item.status] ?? { label: item.status, tone: "warn" as const };
                          return (
                            <div
                              key={item.id}
                              role="button"
                              tabIndex={0}
                              className={`geist-deployment-row${selectedAnalysisId === item.id ? " geist-deployment-row--active" : ""}`}
                              onClick={() => void openSavedAnalysis(item)}
                              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void openSavedAnalysis(item); } }}
                            >
                              <div className="geist-row-primary">
                                <div className="geist-row-title">{item.summary || "需求分析"}</div>
                                <div className="geist-row-sub mono-text">
                                  #{item.id.slice(0, 8)} · {item.protocol === "incompatible" ? "旧协议（只读）" : "v5 协议"}
                                </div>
                              </div>
                              <div className="geist-row-status">
                                <span className="geist-status-line">
                                  <span className={`geist-dot geist-dot--${st.tone}`} />
                                  <span>{st.label}</span>
                                </span>
                                <span className="geist-row-sub tabular-nums">
                                  {item.reviewSummary.pending > 0 ? `待澄清 ${item.reviewSummary.pending}` : `已解决 ${item.reviewSummary.accepted}`}
                                </span>
                              </div>
                              <div className="geist-row-meta mono-text">
                                <div>{item.model}</div>
                                <div className="geist-row-sub">共 {item.reviewSummary.total} 项待决</div>
                              </div>
                              <div className="geist-row-time tabular-nums">
                                <span>{formatShortTime(item.createdAt)}</span>
                                <ArrowRightOutlined className="geist-row-arrow" />
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>

                    {savedAnalysisTotal > 10 && (
                      <Flex justify="end" style={{ marginTop: 14 }}>
                        <Pagination
                          current={savedAnalysisPage}
                          pageSize={10}
                          total={savedAnalysisTotal}
                          showSizeChanger={false}
                          showTotal={(total) => `共 ${total} 份`}
                          onChange={(page) => void loadSavedAnalyses({ page })}
                        />
                      </Flex>
                    )}
                  </div>
                </>
              ) : (
                /* Full-Width Focused Report View (1160px centered, ZERO cramped sidebar!) */
                <div className="vercel-container vercel-report-container">
                  <Flex justify="space-between" align="center" gap={12} wrap className="vercel-report-contextbar">
                    <Flex align="center" gap={10} wrap>
                      <Button
                        size="small"
                        icon={<ArrowLeftOutlined />}
                        onClick={() => {
                          setAnalyses([]);
                          setSavedAnalysisError(undefined);
                        }}
                      >
                        返回列表 ({savedAnalysisTotal})
                      </Button>
                      {savedAnalyses.length > 1 && (
                        <Select
                          size="small"
                          aria-label="快速切换历史报告"
                          value={selectedAnalysisId}
                          style={{ minWidth: 260, maxWidth: 420 }}
                          options={savedAnalyses.map((item) => ({
                            value: item.id,
                            label: `${item.summary?.slice(0, 32) || "需求分析"} · ${formatShortTime(item.createdAt)}`,
                          }))}
                          onChange={(id) => {
                            const target = savedAnalyses.find((item) => item.id === id);
                            if (target) void openSavedAnalysis(target);
                          }}
                        />
                      )}
                    </Flex>
                    <Button
                      type="primary"
                      size="small"
                      icon={<PlusOutlined />}
                      disabled={loading || Boolean(openingAnalysisId)}
                      onClick={() => setNewAnalysisOpen(true)}
                    >
                      新建需求分析
                    </Button>
                  </Flex>

                  {savedAnalysisError && (
                    <Alert
                      type="warning"
                      showIcon
                      message="无法打开这份已保存报告"
                      description={savedAnalysisError}
                      style={{ marginBottom: 18 }}
                    />
                  )}

                  {openingAnalysisId && (
                    <div className="centered-state"><Spin size="large" tip="正在载入报告..." /></div>
                  )}

                  {analyses.map((item) => (
                    <div className="analysis-workspace-sheet" key={item.id}>
                      <AnalysisView response={item.analysis} onReviewSaved={refreshSavedAnalyses} />
                    </div>
                  ))}

                  {loading && (
                    <div className="thinking-card" role="status">
                      <Spin />
                      <Space direction="vertical" size={4}>
                        <Text strong>正在执行需求分析</Text>
                        <Text type="secondary" copyable={{ text: resumeId }}>运行编号 {resumeId}</Text>
                        {analysisStartedAt !== undefined && <Text type="secondary">
                          已等待 <AnalysisElapsed startedAt={analysisStartedAt} />
                        </Text>}
                        <Text type="secondary">耗时随文档长度、知识检索和原文核验变化。可先浏览其他模块，完成后自动保存至项目。</Text>
                      </Space>
                    </div>
                  )}

                  {error && (
                    <Alert
                      type="error"
                      showIcon
                      message="分析失败，流程已停止"
                      description={error}
                      action={<Button size="small" onClick={() => setNewAnalysisOpen(true)}>打开分析资料与恢复选项</Button>}
                      className="failure-alert"
                    />
                  )}
                </div>
              )}

              {/* New Requirement Analysis Drawer */}
              <Drawer
                title="新建需求分析"
                width="min(560px, 100vw)"
                open={newAnalysisOpen}
                onClose={() => setNewAnalysisOpen(false)}
                footer={<div className="composer-wrap">
                  <div className="attachment-summary">
                    <Space size={6} wrap>
                      <PaperClipOutlined />
                      <Text type="secondary">
                        {totalFiles === 0 ? "尚未选择资料" : `已选择 ${totalFiles} 个来源`}
                      </Text>
                      {[...attachments, ...knowledge].map((file) => (
                        <Tag key={file.uid}>{file.name}</Tag>
                      ))}
                    </Space>
                  </div>
                  <div className="composer analysis-action">
                    <Text type="secondary">
                      多模态深度分析 + 定向知识检索 + 确定性引用与契约校验。
                    </Text>
                    <Button
                      type="primary"
                      size="large"
                      icon={<SendOutlined />}
                      loading={loading}
                      onClick={() => void submit()}
                    >
                      {resumeId.trim() ? "从检查点恢复" : "开始分析"}
                    </Button>
                  </div>
                  <Text type="secondary" className="composer-hint">
                    单次最多 {maxUploadFiles} 个文件 · 结论 100% 回链真实原文证据
                  </Text>
                </div>}
              >
                <div className="source-panel">
                  <div>
                    <Title level={5}>分析资料</Title>
                    <Paragraph type="secondary">主需求来源可人工上传，也可通过飞书 MCP 获取；项目知识库作为补充证据，不覆盖本次需求原文。</Paragraph>
                  </div>

                  <Card size="small" title="需求来源">
                    <Radio.Group value={sourceMode} onChange={(event) => setSourceMode(event.target.value)}>
                      <Radio.Button value="manual">人工上传</Radio.Button>
                      <Radio.Button value="feishu_simulated">飞书 MCP（模拟）</Radio.Button>
                    </Radio.Group>
                    {sourceMode === "feishu_simulated" && <Alert type="warning" showIcon message="受控模拟" description="读取版本化的智能导购 PRD，用于验证飞书连接边界与完整分析链；未连接真实飞书账号。" style={{ marginTop: 10 }} />}
                  </Card>

                  <Card size="small" title={<Space><Text strong>所属项目</Text><Tag color="red">必选</Tag></Space>} style={{ marginTop: 12 }}>
                    <Select aria-label="分析所属项目" value={projectId || undefined} placeholder="请选择需求所属项目" style={{ width: "100%" }}
                      onChange={changeProject} options={projectOptions} />
                    {projectId ? <Alert
                      type={activeKnowledge.length || referenceKnowledge.length ? "success" : "warning"}
                      showIcon
                      message={`本次可用 ${activeKnowledge.length} 份正式依据，${referenceKnowledge.length} 份检索参考`}
                      description={[...activeKnowledge.map((item) => `${item.filename}（正式依据）`), ...referenceKnowledge.map((item) => `${item.filename}（检索参考）`)].join("；") || "当前项目没有可装配的知识。"}
                      style={{ marginTop: 10 }}
                    /> : <Text type="secondary">项目决定需求归属、权限边界和可检索的 RAG 知识范围。</Text>}
                  </Card>

                  <Card size="small" title="恢复已有运行（选填）" style={{ marginTop: 12 }}>
                    <Input aria-label="恢复运行编号" value={resumeId} allowClear onChange={(event) => setResumeId(event.target.value)} placeholder="使用原材料和配置，或清空编号开始新分析" />
                  </Card>

                  {sourceMode === "manual" && (
                    <>
                      <UploadPanel
                        title="需求原始资料"
                        description={`本次分析使用的 PRD 与截图（当前上限 ${maxUploadFiles} 份）`}
                        icon={<PaperClipOutlined />}
                        files={attachments}
                        onChange={setAttachments}
                        remaining={remaining}
                        maxFileMb={maxUploadFileMb}
                        roles={sourceRoles} onRoleChange={editSourceRole} defaultRole="prd"
                        priorities={sourcePriorities} onPriorityChange={editSourcePriority}
                      />
                      <UploadPanel
                        title="本次补充附件（非 RAG）"
                        description="只随本次分析发送，不会进入向量库"
                        icon={<FolderOpenOutlined />}
                        files={knowledge}
                        onChange={setKnowledge}
                        remaining={remaining}
                        maxFileMb={maxUploadFileMb}
                        roles={sourceRoles} onRoleChange={editSourceRole} defaultRole="reference"
                        priorities={sourcePriorities} onPriorityChange={editSourcePriority}
                      />
                    </>
                  )}

                  <Alert
                    type="info"
                    showIcon
                    message="统一文档解析"
                    description="PDF、Office、表格和图片统一由 Docling 解析 OCR、表格与版面，含图表页面同步以高细节多模态原图直传主模型。"
                  />

                  <Card size="small" className="boundary-card">
                    <Space direction="vertical" size={6}>
                      <Space>
                        <SafetyCertificateOutlined />
                        <Text strong>需求分析 v5 边界</Text>
                      </Space>
                      <Text type="secondary">
                        当前生效模型：
                        <Text code>
                          {selectedProject?.modelOverride?.enabled
                            ? `${selectedProject.modelOverride.defaultModel || systemSettings?.defaultModel || "gpt-6.2-sol"} (项目覆盖)`
                            : `${systemSettings?.defaultModel || "gpt-6.2-sol"} (系统默认)`}
                        </Text>
                      </Text>
                      <Text type="secondary">只做需求分析与人工澄清基线；下游 Test Model、自动化执行在对应工作台完成。</Text>
                    </Space>
                  </Card>
                </div>
              </Drawer>
            </div>
          ) : activePage === "test-design-v2" ? (
            <TestDesignV2Workbench
              key={projectId}
              projectId={projectId}
              projectName={selectedProject?.name}
              effectiveModelLabel={
                selectedProject?.modelOverride?.enabled
                  ? `${selectedProject.modelOverride.defaultModel || systemSettings?.defaultModel || "gpt-6.2-sol"} (项目覆盖)`
                  : `${systemSettings?.defaultModel || "gpt-6.2-sol"} (系统默认)`
              }
            />
          ) : activePage === "acceptance" ? (
            <div className="vercel-subpage-wrap">
              <AiAcceptance
                key={projectId}
                projectId={projectId}
                projectName={selectedProject?.name}
                defaultModel={
                  selectedProject?.modelOverride?.enabled
                    ? selectedProject.modelOverride.defaultModel || systemSettings?.defaultModel || "gpt-6.2-sol"
                    : systemSettings?.defaultModel || "gpt-6.2-sol"
                }
              />
            </div>
          ) : activePage === "executions" ? (
            <div className="vercel-subpage-wrap"><ExecutionCenter /></div>
          ) : activePage === "settings" ? (
            <SettingsCenter
              section={settingsSection}
              onSectionChange={setSettingsSection}
              selectedProjectId={projectId}
              onProjectsChanged={() => setProjectsReloadTick((tick) => tick + 1)}
              onSystemSettingsChanged={(next) => setSystemSettings(next)}
            />
          ) : activePage === "project-config" ? (
            <div className="vercel-subpage-wrap">
              <QualityManagement
                onOpenProjectSettings={() => {
                  setSettingsSection("projects");
                  setActivePage("settings");
                }}
              />
            </div>
          ) : activePage === "api" ? (
            <ApiTestingV2Workbench
              key={projectId}
              projectId={projectId}
              projectName={selectedProject?.name}
              effectiveModelLabel={
                selectedProject?.modelOverride?.enabled
                  ? `${selectedProject.modelOverride.defaultModel || systemSettings?.defaultModel || "gpt-6.2-sol"} (项目覆盖)`
                  : `${systemSettings?.defaultModel || "gpt-6.2-sol"} (系统默认)`
              }
            />
          ) : activePage === "ui" ? (
            <div className="vercel-subpage-wrap"><UiTesting /></div>
          ) : activePage === "app" ? (
            <div className="vercel-subpage-wrap"><AppTesting /></div>
          ) : activePage === "performance" ? (
            <div className="vercel-subpage-wrap"><PerformanceTesting /></div>
          ) : (
            <div className="vercel-subpage-wrap"><SecurityTesting /></div>
          )}
          </Suspense>
        </Content>
      </div>
    </Refine>
  );
}

export default function App() {
  const { mode } = useThemeMode();
  return (
    <ConfigProvider theme={buildTestmeshTheme(mode)}>
      <AntdApp>
        <Workbench />
      </AntdApp>
    </ConfigProvider>
  );
}
