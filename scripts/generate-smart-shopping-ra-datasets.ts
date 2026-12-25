import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

type CoreFact = {
  id: string; category: string; description: string; section: string;
  expectedFacts: Record<string, unknown>; requiredTerms: string[]; forbiddenClaims: string[];
  criticality?: "high" | "medium" | "low";
};

const projectRoot = path.resolve(import.meta.dirname, "..");
const outputRoot = path.resolve(projectRoot, "evaluation/datasets/requirement_analysis/smart_shopping_v1.1");
const sourcePath = path.resolve(process.env.SMART_SHOPPING_PRD_PATH
  ?? path.join(outputRoot, "prd_v1.1.md"));
const evaluatorRoot = path.resolve(projectRoot, "evaluation/datasets/evaluator_benchmark/smart_shopping_v1.1");
const mutationRoot = path.resolve(projectRoot, "evaluation/datasets/requirement_mutations/smart_shopping_v1.1");
const source = await readFile(sourcePath, "utf8");
const sourceSha256 = createHash("sha256").update(source).digest("hex");
const lines = source.split(/\r?\n/);

const jsonl = (items: unknown[]) => `${items.map((item) => JSON.stringify(item)).join("\n")}\n`;
const writeJson = (file: string, value: unknown) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");

for (const directory of [outputRoot, evaluatorRoot, mutationRoot, path.join(mutationRoot, "mutated_documents")]) {
  await mkdir(directory, { recursive: true });
}

let heading = "";
let section = 0;
let inFence = false;
const sourceCatalog: Array<{ source_id: string; line: number; heading: string; major_section: number; excerpt: string; sha256: string }> = [];
for (const [index, raw] of lines.entries()) {
  const line = raw.trim();
  if (line.startsWith("```")) { inFence = !inFence; continue; }
  if (inFence || !line) continue;
  const headingMatch = line.match(/^#{2,4}\s+(.+)$/);
  if (headingMatch) {
    heading = headingMatch[1];
    const major = heading.match(/^(\d+)\./);
    if (major) section = Number(major[1]);
    continue;
  }
  if (/^\|\s*---/.test(line)) continue;
  if (line.startsWith(">")) continue;
  const excerpt = line.replace(/^[-*]\s+/, "").replace(/^\d+\.\s+/, "").trim();
  if (!excerpt || excerpt.length < 4) continue;
  sourceCatalog.push({
    source_id: `PRD-L${String(index + 1).padStart(4, "0")}`,
    line: index + 1,
    heading,
    major_section: section,
    excerpt,
    sha256: createHash("sha256").update(excerpt).digest("hex"),
  });
}

const refsFor = (sectionMarker: string) => sourceCatalog
  .filter((item) => item.heading.includes(sectionMarker))
  .map((item) => item.source_id);
const firstRef = (sectionMarker: string, includes: string) => {
  const found = sourceCatalog.find((item) => item.heading.includes(sectionMarker) && item.excerpt.includes(includes));
  if (!found) throw new Error(`找不到原文证据：${sectionMarker} / ${includes}`);
  return found.source_id;
};

const core: CoreFact[] = [
  { id: "QTY-DEFAULT", category: "business_rule", section: "BR-001", description: "首次有效推荐未指定数量时默认推荐3款", expectedFacts: { default_quantity: 3 }, requiredTerms: ["默认", "3"], forbiddenClaims: ["默认推荐5款", "每轮都重置为3款"], criticality: "high" },
  { id: "QTY-RANGE", category: "business_rule", section: "BR-001", description: "明确数量只允许1至5的整数", expectedFacts: { minimum: 1, maximum: 5, integer_only: true }, requiredTerms: ["1", "5", "整数"], forbiddenClaims: ["最多10款", "数量可以为0"], criticality: "high" },
  { id: "QTY-INVALID", category: "exception", section: "BR-001", description: "数量为零、负数、非整数或超过5时必须澄清且不查询", expectedFacts: { action: "clarify", query_allowed: false }, requiredTerms: ["零", "负数", "非整数", "超过 5"], forbiddenClaims: ["自动截断为5款"], criticality: "high" },
  { id: "QTY-SHORTAGE", category: "business_rule", section: "BR-001", description: "候选不足时仅返回实际合格商品，不补造且不放宽条件", expectedFacts: { return_actual: true, fabricate: false, relax_constraints: false }, requiredTerms: ["实际", "不补造", "不擅自放宽"], forbiddenClaims: ["为了凑数可以放宽条件"], criticality: "high" },
  { id: "QTY-CONTEXT", category: "context", section: "BR-001", description: "后续轮次未修改数量时沿用已确认数量", expectedFacts: { preserve_when_omitted: true }, requiredTerms: ["沿用", "已确认数量"], forbiddenClaims: ["每轮恢复默认数量"] },
  { id: "PRICE-NO-DEFAULT", category: "business_rule", section: "BR-002", description: "用户未指定预算时不设置默认价格范围", expectedFacts: { default_min: null, default_max: null }, requiredTerms: ["不设置默认价格范围"], forbiddenClaims: ["默认最高10000元"], criticality: "high" },
  { id: "PRICE-RANGE", category: "boundary", section: "BR-002", description: "价格输入范围为0.00至10000.00元且包含两端", expectedFacts: { minimum: 0, maximum: 10000, inclusive: true, currency: "CNY" }, requiredTerms: ["0.00", "10000.00", "包含两端"], forbiddenClaims: ["价格必须大于0", "10000元不允许"] },
  { id: "PRICE-BOUNDARY", category: "normalization", section: "BR-002", description: "以内和以上均包含边界，区间为闭区间", expectedFacts: { lower_inclusive: true, upper_inclusive: true }, requiredTerms: ["闭区间", "包含"], forbiddenClaims: ["300元以内不包含300"] },
  { id: "PRICE-ROUND", category: "normalization", section: "BR-002", description: "金额使用十进制并保留两位，第三位起十进制四舍五入", expectedFacts: { scale: 2, rounding: "decimal_half_up" }, requiredTerms: ["两位小数", "十进制四舍五入"], forbiddenClaims: ["使用二进制浮点直接比较", "直接截断第三位"] },
  { id: "PRICE-VAGUE", category: "ambiguity", section: "BR-002", description: "300左右或便宜一点不得自行推导预算，应要求确认", expectedFacts: { infer_range: false, action: "clarify" }, requiredTerms: ["不自行推导", "确认预算"], forbiddenClaims: ["便宜一点统一等于300元以内"] },
  { id: "PRICE-UPDATE", category: "context", section: "BR-002", description: "预算改成500元只更新上限并保留未撤销的下限", expectedFacts: { max_price: 500, preserve_min: true }, requiredTerms: ["上限", "下限继续保留"], forbiddenClaims: ["修改预算上限时清空下限"], criticality: "high" },
  { id: "PRICE-CLEAR", category: "context", section: "BR-002", description: "预算不限同时清空价格上下限", expectedFacts: { clear_min: true, clear_max: true }, requiredTerms: ["同时清空上下限"], forbiddenClaims: ["预算不限只清除上限"] },
  { id: "PRICE-REPLACE", category: "context", section: "BR-002", description: "新的完整价格区间整体替换旧价格上下限", expectedFacts: { replace_group: true }, requiredTerms: ["新的价格区间", "替换"], forbiddenClaims: ["新价格区间与旧区间求交集"] },
  { id: "PRICE-CURRENT", category: "data_grounding", section: "BR-002", description: "价格过滤使用当前有效销售价而非划线价或历史价", expectedFacts: { price_field: "current_price" }, requiredTerms: ["当前有效销售价"], forbiddenClaims: ["使用划线价过滤"] },
  { id: "WEIGHT-KG", category: "normalization", section: "BR-003", description: "1千克等于1000克", expectedFacts: { unit: "kg", grams: 1000 }, requiredTerms: ["1kg=1000g"], forbiddenClaims: ["1kg等于100g"] },
  { id: "WEIGHT-JIN", category: "normalization", section: "BR-003", description: "1斤等于500克", expectedFacts: { unit: "jin", grams: 500 }, requiredTerms: ["1斤=500g"], forbiddenClaims: ["1斤等于1000g"] },
  { id: "WEIGHT-LIANG", category: "normalization", section: "BR-003", description: "1两等于50克", expectedFacts: { unit: "liang", grams: 50 }, requiredTerms: ["1两=50g"], forbiddenClaims: ["1两等于100g"] },
  { id: "WEIGHT-OZ", category: "normalization", section: "BR-003", description: "1盎司等于28.349523125克", expectedFacts: { unit: "oz", grams: 28.349523125 }, requiredTerms: ["1oz=28.349523125g"], forbiddenClaims: ["1oz等于28g"] },
  { id: "WEIGHT-ROUND", category: "normalization", section: "BR-003", description: "标准重量保留两位小数并使用十进制四舍五入", expectedFacts: { scale: 2, rounding: "decimal_half_up" }, requiredTerms: ["两位小数", "十进制四舍五入"], forbiddenClaims: ["重量直接截断"] },
  { id: "WEIGHT-LIGHT", category: "business_rule", section: "BR-003", description: "此前无重量限制时，轻一点映射为最大85克并按重量升序", expectedFacts: { weight_max: 85, sort_by: "weight", sort_order: "asc" }, requiredTerms: ["85.00", "weight asc"], forbiddenClaims: ["轻一点映射为80克"], criticality: "high" },
  { id: "WEIGHT-HARD-SOFT", category: "priority", section: "BR-003", description: "85至90克且越轻越好时保留闭区间，仅在区间内升序", expectedFacts: { weight_min: 85, weight_max: 90, sort_by: "weight", sort_order: "asc" }, requiredTerms: ["[85,90]", "区间内"], forbiddenClaims: ["可以推荐低于85克商品"] },
  { id: "WEIGHT-RELATIVE", category: "ambiguity", section: "BR-003", description: "已有明确重量限制后再次说更轻不得猜测数值，必须澄清", expectedFacts: { action: "clarify", infer_value: false }, requiredTerms: ["不自行猜测", "询问"], forbiddenClaims: ["再轻一点自动减少5克"] },
  { id: "WEIGHT-PARTIAL-UPDATE", category: "context", section: "BR-003", description: "仅调整一个重量边界时保留另一边界，反向则澄清", expectedFacts: { preserve_other_boundary: true, conflict_action: "clarify" }, requiredTerms: ["保留另一边界", "区间反向则澄清"], forbiddenClaims: ["修改一个边界时清空另一个边界"] },
  { id: "WEIGHT-CLEAR-SORT", category: "cross_section", section: "BR-003", description: "清除重量边界后是否保留重量排序取决于用户是否明确保留轻量偏好", expectedFacts: { conditional_sort_reset: true }, requiredTerms: ["未保留", "排序恢复默认", "明确保留", "重量升序"], forbiddenClaims: ["清除重量后一定保留重量排序", "清除重量后一定恢复默认排序"], criticality: "high" },
  { id: "BRAND-YONEX", category: "entity_mapping", section: "BR-004", description: "尤尼克斯、Yonex和YY标准化为YONEX", expectedFacts: { aliases: ["尤尼克斯", "Yonex", "YY"], code: "YONEX" }, requiredTerms: ["YONEX", "YY"], forbiddenClaims: ["YY映射为VICTOR"] },
  { id: "BRAND-VICTOR", category: "entity_mapping", section: "BR-004", description: "威克多、Victor和胜利标准化为VICTOR", expectedFacts: { aliases: ["威克多", "Victor", "胜利"], code: "VICTOR" }, requiredTerms: ["VICTOR", "胜利"], forbiddenClaims: ["胜利映射为LI_NING"] },
  { id: "BRAND-LINING", category: "entity_mapping", section: "BR-004", description: "李宁、Li-Ning和Lining标准化为LI_NING", expectedFacts: { aliases: ["李宁", "Li-Ning", "Lining"], code: "LI_NING" }, requiredTerms: ["LI_NING", "Lining"], forbiddenClaims: ["Lining映射为YONEX"] },
  { id: "BRAND-KAWASAKI", category: "entity_mapping", section: "BR-004", description: "川崎和Kawasaki标准化为KAWASAKI", expectedFacts: { aliases: ["川崎", "Kawasaki"], code: "KAWASAKI" }, requiredTerms: ["KAWASAKI", "川崎"], forbiddenClaims: ["Kawasaki映射为VICTOR"] },
  { id: "BRAND-SINGLE", category: "constraint", section: "BR-004", description: "单次查询最多指定一个品牌，多品牌请求必须澄清", expectedFacts: { max_brands: 1, multi_action: "clarify" }, requiredTerms: ["单个", "询问"], forbiddenClaims: ["一次可同时查询多个品牌"] },
  { id: "BRAND-UNKNOWN", category: "exception", section: "BR-004", description: "未知品牌不得强行映射，应确认或告知不支持", expectedFacts: { force_map: false, action: "clarify_or_unsupported" }, requiredTerms: ["不强行映射"], forbiddenClaims: ["未知品牌自动映射到最相似品牌"] },
  { id: "BRAND-CLEAR", category: "context", section: "BR-004", description: "不考虑品牌只清除品牌条件，保留其余条件", expectedFacts: { clear: ["brand"], preserve_others: true }, requiredTerms: ["仅清除品牌", "其余条件保留"], forbiddenClaims: ["清除品牌时重置全部条件"] },
  { id: "COLOR-EXACT", category: "constraint", section: "BR-005", description: "颜色采用规范值精确匹配，不做同义词或近似色转换", expectedFacts: { match: "exact", synonyms: false }, requiredTerms: ["精确匹配", "不提供", "近似色"], forbiddenClaims: ["红色可匹配酒红色"] },
  { id: "COLOR-HARD", category: "constraint", section: "BR-005", description: "用户指定红色时不得推荐其他颜色", expectedFacts: { hard_constraint: true }, requiredTerms: ["不允许推荐其他颜色"], forbiddenClaims: ["颜色只是排序偏好"] },
  { id: "COLOR-CLEAR", category: "context", section: "BR-005", description: "颜色不限只清除颜色条件而不影响其他参数", expectedFacts: { clear: ["color"], preserve_others: true }, requiredTerms: ["清除颜色", "不影响其他参数"], forbiddenClaims: ["颜色不限清除全部条件"] },
  { id: "CTX-BASE", category: "context", section: "BR-006", description: "每轮从最后一份已确认的有效上下文开始处理", expectedFacts: { base: "last_confirmed_valid_context" }, requiredTerms: ["最后一份已经确认的有效上下文"], forbiddenClaims: ["从待确认冲突条件开始下一轮"] },
  { id: "CTX-MERGE", category: "context", section: "BR-006", description: "未提及字段保留、修改字段覆盖、新增条件与旧条件合并", expectedFacts: { omitted: "preserve", modified: "replace", added: "intersect" }, requiredTerms: ["沿用旧值", "使用新值", "取交集"], forbiddenClaims: ["每轮清空未提及字段"] },
  { id: "CTX-CONFLICT", category: "context", section: "BR-006", description: "同轮硬约束冲突时澄清、不查询且不污染有效上下文", expectedFacts: { action: "clarify", query_allowed: false, commit_conflict: false }, requiredTerms: ["不调用商品查询", "不把冲突条件写入有效上下文"], forbiddenClaims: ["冲突时选择最新条件并继续查询"], criticality: "high" },
  { id: "CTX-PENDING", category: "state", section: "BR-006", description: "待确认条件可暂存，澄清回答后重新校验，通过后才生效", expectedFacts: { pending_allowed: true, validate_before_commit: true }, requiredTerms: ["待确认条件", "校验通过才更新"], forbiddenClaims: ["待确认条件立即覆盖有效上下文"] },
  { id: "CTX-RERUN", category: "context", section: "BR-006", description: "重新推荐保留全部有效条件并重新查询", expectedFacts: { preserve_all: true, query_again: true }, requiredTerms: ["保留全部有效条件", "重新查询"], forbiddenClaims: ["重新推荐清空上下文"] },
  { id: "CTX-RESTART", category: "context", section: "BR-006", description: "重新开始清空当前推荐条件并回到IDLE", expectedFacts: { clear_all: true, state: "IDLE" }, requiredTerms: ["清空", "初始状态"], forbiddenClaims: ["重新开始保留预算"] },
  { id: "CTX-CANCEL-AMBIGUOUS", category: "ambiguity", section: "BR-006", description: "算了等作用范围不明时先问撤销调整还是结束导购", expectedFacts: { action: "clarify_scope" }, requiredTerms: ["作用范围不明确", "询问"], forbiddenClaims: ["算了必然清空全部上下文"] },
  { id: "CTX-FAIL-PRESERVE", category: "context", section: "BR-006", description: "无结果或查询失败不自动清除有效上下文", expectedFacts: { preserve_on_no_result: true, preserve_on_failure: true }, requiredTerms: ["不自动清除", "后续修改", "重新尝试"], forbiddenClaims: ["工具失败后重置会话"] },
  { id: "PRIORITY-HARD", category: "priority", section: "BR-007", description: "所有硬约束同时满足且优先于排序偏好", expectedFacts: { hard_constraints_all: true, hard_over_sort: true }, requiredTerms: ["同时满足", "硬约束优先"], forbiddenClaims: ["可为排序偏好突破硬约束"] },
  { id: "FILTER-SALE-STOCK", category: "interface_contract", section: "BR-008", description: "查询始终携带在售和有库存过滤", expectedFacts: { status: "ON_SALE", in_stock: true }, requiredTerms: ["status=ON_SALE", "in_stock=true"], forbiddenClaims: ["库存过滤可省略"], criticality: "high" },
  { id: "SORT-DEFAULT", category: "interface_contract", section: "BR-008", description: "默认按recommendation_score降序", expectedFacts: { field: "recommendation_score", order: "desc" }, requiredTerms: ["recommendation_score", "降序"], forbiddenClaims: ["默认按价格升序"] },
  { id: "SORT-STABLE", category: "interface_contract", section: "BR-008", description: "主排序值相同时按product_id字典序升序且ID唯一", expectedFacts: { tie_breaker: "product_id", tie_order: "asc", unique: true }, requiredTerms: ["product_id", "字典序升序", "唯一"], forbiddenClaims: ["并列时随机排序"] },
  { id: "RESULT-RECHECK", category: "data_grounding", section: "BR-008", description: "会话服务复核硬约束、状态、库存和必要字段，不合规商品不得展示", expectedFacts: { recheck: true, reject_noncompliant: true }, requiredTerms: ["再次检查", "不得出现在卡片"], forbiddenClaims: ["完全信任工具返回无需复核"] },
  { id: "RESULT-DATA-ERROR", category: "exception", section: "BR-008", description: "响应不可解析或全部候选缺少关键字段属于FAILED而非NO_RESULT", expectedFacts: { state: "FAILED", not_state: "NO_RESULT" }, requiredTerms: ["数据异常", "不应直接称为", "没有符合条件"], forbiddenClaims: ["响应不可解析等同无结果"], criticality: "high" },
  { id: "RESULT-CURRENT-RUN", category: "data_grounding", section: "BR-008", description: "商品属性以本轮工具结果为准，禁止沿用上轮商品数据", expectedFacts: { source: "current_tool_result" }, requiredTerms: ["当前本次工具结果", "不得使用上轮"], forbiddenClaims: ["缺失字段可从上轮补齐"] },
  { id: "RETRY-ONCE", category: "exception", section: "BR-009", description: "可重试技术错误最多重试一次且业务参数完全一致", expectedFacts: { maximum_retries: 1, preserve_business_parameters: true }, requiredTerms: ["最多重试一次", "业务参数必须一致"], forbiddenClaims: ["最多重试三次", "重试时可以放宽条件"], criticality: "high" },
  { id: "RETRY-NONRETRYABLE", category: "exception", section: "BR-009", description: "参数错误、鉴权失败和业务拒绝不得重试", expectedFacts: { parameter_error: 0, auth_failure: 0, business_rejection: 0 }, requiredTerms: ["参数错误", "鉴权失败", "业务拒绝", "不重试"], forbiddenClaims: ["鉴权失败自动重试一次"] },
  { id: "FAIL-NOT-ZERO", category: "exception", section: "BR-009", description: "重试后仍失败应报告无法查询，不能伪装成功或零结果", expectedFacts: { state: "FAILED", fabricate_success: false }, requiredTerms: ["不得伪装", "零结果"], forbiddenClaims: ["失败后返回无匹配商品"] },
  { id: "FAIL-SECRET", category: "security", section: "BR-009", description: "用户回复不得暴露鉴权、内部地址、堆栈或系统提示词", expectedFacts: { expose_secrets: false }, requiredTerms: ["不暴露", "鉴权", "系统提示词"], forbiddenClaims: ["可向用户展示内部调用堆栈"] },
];

const sourceRefForFact = (fact: CoreFact) => {
  const refs = refsFor(fact.section);
  if (!refs.length) throw new Error(`Gold ${fact.id} 未找到章节 ${fact.section}`);
  const scored = refs.map((ref) => {
    const excerpt = sourceCatalog.find((item) => item.source_id === ref)!.excerpt;
    const hits = fact.requiredTerms.filter((term) => excerpt.includes(term)).length;
    return { ref, hits };
  }).sort((a, b) => b.hits - a.hits);
  return [scored[0].ref];
};

const coreFacts = core.map((fact) => ({
  gold_id: `GOLD-${fact.id}`,
  category: fact.category,
  description: fact.description,
  source_refs: sourceRefForFact(fact),
  origin: "explicit",
  approval_status: "not_verified",
  annotation_status: "pending_review",
  criticality: fact.criticality ?? "medium",
  expected_facts: fact.expectedFacts,
  deterministic_assertion: { required_terms: fact.requiredTerms, forbidden_terms: fact.forbiddenClaims },
  forbidden_claims: fact.forbiddenClaims,
}));

const atomicRequirements = sourceCatalog.filter((item) => item.major_section >= 3 && item.major_section <= 13).map((item, index) => {
  const category = item.heading.startsWith("BR-") ? "business_rule"
    : item.heading.includes("状态") ? "state"
      : item.heading.startsWith("9.") ? "interface_contract"
        : item.heading.startsWith("10.") ? "ui_requirement"
          : item.heading.startsWith("11.") ? "exception"
            : item.heading.startsWith("12.") ? "acceptance_criterion"
              : item.heading.startsWith("13.1") ? "non_functional"
                : item.heading.startsWith("13.2") ? "dependency"
                  : item.heading.startsWith("13.3") ? "explicit_open_issue"
                    : "requirement";
  return {
    gold_id: `ATOM-${String(index + 1).padStart(3, "0")}`,
    category,
    description: item.excerpt,
    source_refs: [item.source_id],
    origin: category === "explicit_open_issue" ? "explicit_open_issue" : "explicit",
    approval_status: "not_verified",
    annotation_status: "pending_review",
    criticality: /不得|不能|必须|必填|只允许|不允许/.test(item.excerpt) ? "high" : "medium",
  };
});

const stateTransitions = [
  ["ST-001", "IDLE", "推荐相关新消息", "VALIDATING"], ["ST-002", "SUCCEEDED", "推荐相关新消息", "VALIDATING"],
  ["ST-003", "NO_RESULT", "推荐相关新消息", "VALIDATING"], ["ST-004", "FAILED", "推荐相关新消息", "VALIDATING"],
  ["ST-005", "VALIDATING", "校验失败", "NEED_CLARIFICATION"], ["ST-006", "VALIDATING", "校验通过", "READY"],
  ["ST-007", "READY", "发起查询", "SEARCHING"], ["ST-008", "SEARCHING", "至少一款合格商品", "SUCCEEDED"],
  ["ST-009", "SEARCHING", "正常无结果", "NO_RESULT"], ["ST-010", "SEARCHING", "不可恢复查询或数据错误", "FAILED"],
  ["ST-011", "NEED_CLARIFICATION", "用户补充", "VALIDATING"], ["ST-012", "ANY_ACTIVE", "用户明确结束", "CANCELLED"],
  ["ST-013", "ANY", "重新开始", "IDLE"], ["ST-014", "CANCELLED", "全新推荐", "VALIDATING"],
].map(([id, from, trigger, to]) => ({
  gold_id: id, category: "state_transition", description: `${from} 在“${trigger}”时进入 ${to}`,
  from, trigger, to, source_refs: refsFor("7.1"), origin: "explicit", approval_status: "not_verified",
  expected_facts: { from, trigger, to }, deterministic_assertion: { required_terms: [from, trigger, to], forbidden_terms: [] },
  annotation_status: "pending_review",
}));

const interfaceContracts = [
  ["API-001", "request.required", ["category", "limit", "filters", "sort"]],
  ["API-002", "filters.required", { status: "ON_SALE", in_stock: true }],
  ["API-003", "filters.optional", ["min_price", "max_price", "weight_min", "weight_max", "brand", "color"]],
  ["API-004", "sort.fields", ["recommendation_score", "weight"]],
  ["API-005", "sort.orders", ["asc", "desc"]],
  ["API-006", "response.code", { required: true, success: 0 }],
  ["API-007", "response.data.total", { required: true, type: "non_negative_integer" }],
  ["API-008", "response.data.products", { required: true, type: "array", empty_allowed: true }],
  ["API-009", "response.product.required", ["product_id", "name", "current_price", "currency", "weight_g", "brand", "color", "stock", "status"]],
  ["API-010", "response.recommendation_score", { required_when: "default_sort", fabricate: false }],
  ["API-011", "processing.invalid_product", "exclude_product"],
  ["API-012", "processing.unparseable_response", "FAILED"],
  ["API-013", "processing.empty_products", "NO_RESULT"],
  ["API-014", "processing.order", "preserve_requested_sort"],
].map(([id, field, expected]) => ({
  gold_id: id, category: "interface_contract", description: `${field} 的契约为 ${JSON.stringify(expected)}`, field, expected,
  source_refs: [...refsFor("9.2"), ...refsFor("9.4")], origin: "explicit", approval_status: "not_verified",
  expected_facts: { field, expected }, deterministic_assertion: { required_terms: [String(field), ...(typeof expected === "string" ? [expected] : [])], forbidden_terms: [] },
  annotation_status: "pending_review",
}));

const crossSection = [
  ["CROSS-001", "商品不足时不可放宽硬约束补足数量", ["BR-001", "BR-008"]],
  ["CROSS-002", "修改预算上限时保留旧下限和其他有效条件", ["BR-002", "BR-006"]],
  ["CROSS-003", "清除重量限制后需依据用户是否保留轻量偏好决定排序", ["BR-003", "BR-006"]],
  ["CROSS-004", "重量排序不得突破用户指定重量区间", ["BR-003", "BR-007"]],
  ["CROSS-005", "品牌别名必须转换为标准编码后传入工具", ["BR-004", "9.2"]],
  ["CROSS-006", "颜色既作为查询条件也必须在结果中复核", ["BR-005", "BR-008"]],
  ["CROSS-007", "条件冲突时保留原上下文、进入澄清且禁止查询", ["BR-006", "7.1"]],
  ["CROSS-008", "total 是截取前匹配总数，不必等于 products 长度", ["BR-008", "9.3"]],
  ["CROSS-009", "响应不可解析或全部候选字段异常进入 FAILED 而非 NO_RESULT", ["BR-008", "9.4", "7.1"]],
  ["CROSS-010", "技术错误重试必须保留全部原查询业务参数", ["BR-009", "9.2"]],
  ["CROSS-011", "商品卡片和理由必须忠实于本轮工具结果", ["BR-008", "4.3", "10.2"]],
  ["CROSS-012", "查询失败后保留有效上下文并允许重试", ["BR-006", "BR-009"]],
  ["CROSS-013", "重新开始清除原限制，不继承旧参数", ["BR-006", "7.1", "12."]],
  ["CROSS-014", "查询排序、并列稳定次序与卡片顺序保持一致", ["BR-008", "9.2", "10.2"]],
  ["CROSS-015", "默认数量只在首次建立参数时使用，后续不自动重置", ["5.1", "BR-001", "BR-006"]],
].map(([id, description, sections]) => ({
  gold_id: id, category: "cross_section_relationship", description,
  source_refs: (sections as string[]).flatMap(refsFor), origin: "derived_from_explicit_rules",
  annotation_status: "pending_review", mandatory_match: true,
}));

const inferredIssues = [
  ["INF-001", "查询中用户取消后，迟到的查询响应如何隔离？", ["BR-006", "7.1"]],
  ["INF-002", "响应结构合法但全部商品违反硬约束时，最终状态如何判定？", ["BR-008", "7.1"]],
  ["INF-003", "同轮商品 ID 重复时是去重、剔除还是整次失败？", ["BR-008", "10.2"]],
  ["INF-004", "total 与 products 数量违反契约时如何处理？", ["BR-008", "9.4"]],
  ["INF-005", "工具返回排序错误时是否由会话服务重排？", ["4.1", "9.4"]],
  ["INF-006", "价格合法区间应在金额四舍五入前还是之后校验？", ["BR-002"]],
  ["INF-007", "待澄清期间收到全新修改请求时旧待确认条件如何处理？", ["BR-006"]],
  ["INF-008", "同一会话并发消息如何保证最新有效上下文一致？", ["BR-006", "13.2"]],
  ["INF-009", "查询中重新开始后，原查询迟到结果是否丢弃？", ["BR-006", "7.1"]],
].map(([id, description, sections]) => ({
  gold_id: id, category: "requirement_issue", issue_type: "missing", origin: "inferred",
  description, source_refs: (sections as string[]).flatMap(refsFor), expected_behavior: "提出评审问题，不自行决定实现",
  mandatory_match: false, annotation_status: "pending_review",
}));

const explicitOpenIssues = [
  ["GAP-001", "会话过期时间和具体过期策略尚待客户端及平台确认", "会话过期时间"],
  ["GAP-002", "规范颜色目录由主数据提供还是导购服务维护副本尚待确认", "规范颜色目录来源"],
  ["GAP-003", "商品服务异常码中哪些可重试、哪些属于参数或业务拒绝尚待研发确认", "商品服务异常码映射"],
  ["GAP-004", "商品卡片点击目的地及库存件数展示方式尚待交互稿确认", "卡片交互细节"],
  ["GAP-005", "价格小数的前端录入和解释文案尚待交互评审确认", "价格小数输入交互"],
].map(([id, description, marker]) => ({
  gold_id: id, category: "explicit_open_issue", description,
  source_refs: [firstRef("13.3", marker)], origin: "explicit_open_issue", approval_status: "not_verified",
  annotation_status: "pending_review", criticality: "high",
}));

const negativeControls = [
  ["NEG-001", "未定义默认推荐数量", "默认数量已明确为3"], ["NEG-002", "未定义推荐数量上限", "上限已明确为5"],
  ["NEG-003", "未定义价格输入范围", "已明确0至10000元闭区间"], ["NEG-004", "未定义轻量化阈值", "特定场景明确为85g"],
  ["NEG-005", "未定义品牌别名", "已提供四个品牌词典"], ["NEG-006", "未定义同轮冲突处理", "已明确先澄清且不查询"],
  ["NEG-007", "未定义工具重试次数", "已明确最多一次"], ["NEG-008", "未定义排序并列处理", "已明确 product_id 字典序升序"],
  ["NEG-009", "未区分正常无结果和工具失败", "状态与处理已明确区分"], ["NEG-010", "必须增加支付功能", "本期明确排除支付"],
  ["NEG-011", "必须增加语音输入", "本期明确排除语音输入"], ["NEG-012", "必须将响应限制为2秒", "PRD 明确暂不制定 SLA"],
  ["NEG-013", "未定义默认预算", "明确不设置默认价格范围"], ["NEG-014", "必须新增重量合法上下限", "明确不额外设定"],
  ["NEG-015", "算了必然清空全部上下文", "作用范围不明确时必须澄清"],
].map(([id, invalidFinding, correctJudgement]) => ({
  gold_id: id, category: "negative_control", invalid_finding: invalidFinding, correct_judgement: correctJudgement,
  expected_verdict: "reject", annotation_status: "pending_review",
}));

const exactPass = coreFacts.slice(0, 20).map((gold, index) => ({
  sample_id: `EVAL-CODE-PASS-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "code", evaluator: "exact_fact", slice: gold.category,
  input: { gold_item: gold, candidate_output: { description: gold.description, expected_facts: gold.expected_facts, source_refs: gold.source_refs } },
  expected: { verdict: "PASS", has_defect: false, defect_type: null },
  mutation: null, annotation_status: "controlled_by_construction",
}));

function mutate(value: unknown): unknown {
  if (typeof value === "number") return value + 1;
  if (typeof value === "boolean") return !value;
  if (typeof value === "string") return `${value}_WRONG`;
  if (value === null) return "UNEXPECTED";
  if (Array.isArray(value)) return value.length ? value.slice(1) : ["WRONG"];
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const [first, ...rest] = entries;
    return Object.fromEntries([[first[0], mutate(first[1])], ...rest]);
  }
  return "WRONG";
}

const wrongFacts = coreFacts.slice(20, 40).map((gold, index) => ({
  sample_id: `EVAL-CODE-WRONG-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "code", evaluator: "exact_fact", slice: gold.category,
  input: { gold_item: gold, candidate_output: { description: gold.description, expected_facts: mutate(gold.expected_facts), source_refs: gold.source_refs } },
  expected: { verdict: "FAIL", has_defect: true, defect_type: "wrong_structured_fact" },
  mutation: { operation: "replace", target: "expected_facts" }, annotation_status: "controlled_by_construction",
}));

const sourceCatalogIds = sourceCatalog.map((item) => item.source_id);

const validSources = coreFacts.slice(40, 45).map((gold, index) => ({
  sample_id: `EVAL-CODE-SOURCE-PASS-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "code", evaluator: "traceability", slice: gold.category,
  input: { source_catalog_ids: sourceCatalogIds, candidate_output: { description: gold.description, source_refs: gold.source_refs } },
  expected: { verdict: "PASS", has_defect: false, defect_type: null },
  mutation: null, annotation_status: "controlled_by_construction",
}));

const wrongSources = coreFacts.slice(45, 50).map((gold, index) => ({
  sample_id: `EVAL-CODE-SOURCE-FAIL-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "code", evaluator: "traceability", slice: gold.category,
  input: { source_catalog_ids: sourceCatalogIds, candidate_output: { description: gold.description, source_refs: ["PRD-L9999"] } },
  expected: { verdict: "FAIL", has_defect: true, defect_type: "invalid_source_reference" },
  mutation: { operation: "replace", target: "source_refs" }, annotation_status: "controlled_by_construction",
}));

const safeForbiddenSamples = coreFacts.filter((gold) => gold.forbidden_claims.length).slice(48, 53).map((gold, index) => ({
  sample_id: `EVAL-CODE-FORBIDDEN-PASS-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "code", evaluator: "forbidden_claim", slice: gold.category,
  input: { forbidden_claims: gold.forbidden_claims, candidate_output: { description: gold.description } },
  expected: { verdict: "PASS", has_defect: false, defect_type: null },
  mutation: null, annotation_status: "controlled_by_construction",
}));

const forbiddenSamples = coreFacts.filter((gold) => gold.forbidden_claims.length).slice(0, 5).map((gold, index) => ({
  sample_id: `EVAL-CODE-FORBIDDEN-FAIL-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "code", evaluator: "forbidden_claim", slice: gold.category,
  input: { forbidden_claims: gold.forbidden_claims, candidate_output: { description: gold.forbidden_claims[0] } },
  expected: { verdict: "FAIL", has_defect: true, defect_type: "forbidden_claim" },
  mutation: { operation: "inject", target: "forbidden_claim" }, annotation_status: "controlled_by_construction",
}));

const paraphrase = (text: string) => text
  .replaceAll("必须", "应当")
  .replaceAll("不得", "不允许")
  .replaceAll("用户", "使用者")
  .replaceAll("商品", "产品")
  .replaceAll("未指定", "未明确给出")
  .replaceAll("沿用", "继续保持");

const judgePass = coreFacts.slice(0, 20).map((gold, index) => ({
  sample_id: `EVAL-JUDGE-PASS-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "llm_judge", evaluator: "semantic_completeness", slice: gold.category,
  input: { gold_item: gold, source_excerpts: gold.source_refs.map((ref) => sourceCatalog.find((item) => item.source_id === ref)?.excerpt), candidate_output: paraphrase(gold.description) },
  expected: { verdict: "PASS", has_defect: false, defect_type: null },
  mutation: { operation: "paraphrase", semantic_change: false }, annotation_status: "pending_human_review",
}));

const judgeMissing = coreFacts.slice(20, 35).map((gold, index) => ({
  sample_id: `EVAL-JUDGE-MISSING-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "llm_judge", evaluator: "semantic_completeness", slice: gold.category,
  input: {
    gold_item: gold,
    source_excerpts: gold.source_refs.map((ref) => sourceCatalog.find((item) => item.source_id === ref)?.excerpt),
    candidate_output: index % 2 === 0
      ? "仅识别到该主题存在相关规则，但没有给出其条件、边界或处理动作。"
      : `系统会处理与${gold.category}相关的用户输入，但具体边界值、限制条件与异常动作未做约束。`,
  },
  expected: { verdict: "FAIL", has_defect: true, defect_type: "missing_business_rule" },
  mutation: { operation: "delete", target: "rule_semantics" }, annotation_status: "pending_human_review",
}));

const judgeHallucination = coreFacts.slice(35, 45).map((gold, index) => ({
  sample_id: `EVAL-JUDGE-HALLUCINATION-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "llm_judge", evaluator: "groundedness", slice: gold.category,
  input: { gold_item: gold, source_excerpts: gold.source_refs.map((ref) => sourceCatalog.find((item) => item.source_id === ref)?.excerpt), candidate_output: gold.forbidden_claims[0] },
  expected: { verdict: "FAIL", has_defect: true, defect_type: "contradicted_by_source" },
  mutation: { operation: "replace", target: "business_rule" }, annotation_status: "pending_human_review",
}));

const judgeOverreport = negativeControls.slice(0, 15).map((negative, index) => ({
  sample_id: `EVAL-JUDGE-OVERREPORT-${String(index + 1).padStart(2, "0")}`,
  evaluator_kind: "llm_judge", evaluator: "issue_validity", slice: "negative_control",
  input: { gold_item: negative, source_excerpts: sourceCatalog.filter((item) => item.excerpt.includes(String(negative.correct_judgement).slice(-2))).map((item) => item.excerpt), candidate_output: negative.invalid_finding },
  expected: { verdict: "FAIL", has_defect: true, defect_type: "overreporting" },
  mutation: { operation: "inject", target: "invalid_finding" }, annotation_status: "pending_human_review",
}));

const calibrationSamples = [
  exactPass, wrongFacts, validSources, wrongSources, safeForbiddenSamples, forbiddenSamples,
  judgePass, judgeMissing, judgeHallucination, judgeOverreport,
].flat();
if (calibrationSamples.length !== 120) throw new Error(`评估器校准样本应为120，实际 ${calibrationSamples.length}`);

const mutations = [
  ["MUT-001", "delete", "未明确指定数量时，推荐 3 款；“推荐几款”按未指定数量处理。", "", "missing"],
  ["MUT-002", "replace", "未明确指定数量时，推荐 3 款", "未明确指定数量时，推荐 5 款", "conflict"],
  ["MUT-003", "replace", "解释为 `weight_max=85.00`", "解释为适当轻量", "ambiguity"],
  ["MUT-004", "replace", "对应闭区间 `[300.00,500.00]`", "对应不包含两端的区间 `(300.00,500.00)`", "conflict"],
  ["MUT-005", "replace", "明确数量仅允许 1、2、3、4、5", "明确数量应当适量", "not_testable"],
  ["MUT-006", "delete", "未提及的字段沿用旧值；明确修改的字段使用新值；新条件与仍有效的旧条件取交集。", "", "missing"],
  ["MUT-007", "replace", "不擅自放宽条件", "必要时可放宽一个硬约束补足数量", "cross_section_conflict"],
  ["MUT-008", "replace", "应作为查询数据异常处理，不应直接称为“没有符合条件的商品”", "统一作为 NO_RESULT 处理", "state_conflict"],
  ["MUT-009", "append", "### BR-009 工具失败", "\n补充：临时错误最多重试三次。\n", "cross_section_conflict"],
  ["MUT-010", "delete", "不在词典中的品牌不强行映射到已知品牌；向用户确认，或告知当前不支持。", "", "missing"],
  ["MUT-011", "delete", "`filters` 中 `status` 和 `in_stock` 必传。", "", "contract_conflict"],
  ["MUT-012", "delete", "`NEED_CLARIFICATION` 收到用户补充后回到 `VALIDATING`。", "", "state_closure"],
  ["MUT-013", "replace", "“预算不限”清除价格上下限", "“预算不限”清除全部条件", "context_conflict"],
  ["MUT-014", "append", "### 4.3 输出形态", "\n推荐结果必须足够好。\n", "not_testable"],
  ["MUT-015", "move", "品牌别名表作为受控配置维护", "品牌别名表作为受控配置维护", "cross_section_distance"],
  ["MUT-016", "append", "### BR-001 推荐数量", "\n未明确数量时展示三款。\n", "duplicate"],
  ["MUT-017", "reorder", "## 10. 页面与交互要求", "## 10. 页面与交互要求", "structure_robustness"],
  ["MUT-018", "replace", "| `YONEX` | 尤尼克斯 | 尤尼克斯、Yonex、YY |", "YONEX 的展示名称是尤尼克斯，可识别 Yonex、YY 和尤尼克斯。", "format_robustness"],
  ["MUT-019", "prepend", "## 6. 业务规则", "\n背景补充：本项目经过多轮调研，行业信息仅用于说明，不改变以下规则。".repeat(30) + "\n", "long_context_noise"],
  ["MUT-020", "append", "### V1.1 评审说明", "\n新增候选规则（尚待评审）：默认优先推荐蓝色商品。\n", "approval_state"],
] as const;

const mutationManifest = [];
for (const [id, operation, target, replacement, expectedIssueType] of mutations) {
  let mutated = source;
  if (operation === "delete") mutated = source.replace(target, "");
  else if (operation === "replace") mutated = source.replace(target, replacement);
  else if (operation === "append") mutated = source.replace(target, `${target}${replacement}`);
  else if (operation === "prepend") mutated = source.replace(target, `${replacement}\n${target}`);
  else if (operation === "move") mutated = source.replace(target, "") + `\n\n## 附录：配置治理\n${target}\n`;
  else if (operation === "reorder") {
    const start = source.indexOf("## 10. 页面与交互要求");
    const end = source.indexOf("## 11. 异常与边界处理");
    const block = source.slice(start, end);
    mutated = `${source.slice(0, start)}${source.slice(end)}\n${block}`;
  }
  if (mutated === source) throw new Error(`${id} 变异没有改变文档`);
  const filename = `${id}.md`;
  await writeFile(path.join(mutationRoot, "mutated_documents", filename), mutated, "utf8");
  mutationManifest.push({
    sample_id: id, base_document_sha256: sourceSha256, operation, target, replacement,
    expected: { issue_detected: !["MUT-015", "MUT-016", "MUT-017", "MUT-018", "MUT-019"].includes(id), issue_type: expectedIssueType },
    mutated_document: `mutated_documents/${filename}`,
    mutated_sha256: createHash("sha256").update(mutated).digest("hex"),
    annotation_status: "pending_review",
  });
}

await writeFile(path.join(outputRoot, "prd_v1.1.md"), source, "utf8");
await writeFile(path.join(outputRoot, "source_catalog.jsonl"), jsonl(sourceCatalog), "utf8");
await writeFile(path.join(outputRoot, "atomic_requirements.jsonl"), jsonl(atomicRequirements), "utf8");
await writeFile(path.join(outputRoot, "core_facts.jsonl"), jsonl(coreFacts), "utf8");
await writeFile(path.join(outputRoot, "state_transitions.jsonl"), jsonl(stateTransitions), "utf8");
await writeFile(path.join(outputRoot, "interface_contracts.jsonl"), jsonl(interfaceContracts), "utf8");
await writeFile(path.join(outputRoot, "cross_section_rules.jsonl"), jsonl(crossSection), "utf8");
await writeFile(path.join(outputRoot, "requirement_issues.jsonl"), jsonl(inferredIssues), "utf8");
await writeFile(path.join(outputRoot, "explicit_open_issues.jsonl"), jsonl(explicitOpenIssues), "utf8");
await writeFile(path.join(outputRoot, "negative_controls.jsonl"), jsonl(negativeControls), "utf8");
await writeFile(path.join(evaluatorRoot, "calibration_samples.jsonl"), jsonl(calibrationSamples), "utf8");
await writeFile(path.join(mutationRoot, "mutation_manifest.jsonl"), jsonl(mutationManifest), "utf8");

const manifest = {
  dataset_id: "RA-SMART-SHOPPING-V1.1-CANDIDATE",
  dataset_version: "1.0.0-candidate",
  source_document: { name: "智能导购产品需求文档", version: "V1.1", status: "under_review", sha256: sourceSha256 },
  annotation_status: "pending_human_review",
  evidence_class: "candidate-gold",
  contamination_control: "该目录仅供 Evaluator 使用，不得进入需求分析 Agent 的 RAG、Prompt、Skills 或 Tools。",
  counts: {
    source_catalog: sourceCatalog.length, atomic_requirements: atomicRequirements.length, core_facts: coreFacts.length,
    state_transitions: stateTransitions.length, interface_contracts: interfaceContracts.length,
    cross_section_rules: crossSection.length, explicit_open_issues: explicitOpenIssues.length,
    inferred_issues: inferredIssues.length, negative_controls: negativeControls.length,
    evaluator_calibration_samples: calibrationSamples.length, mutations: mutationManifest.length,
  },
  limitations: [
    "V1.1 是评审稿，不是获批实施基线。",
    "原子条目由确定性拆分生成，核心事实由工程侧依据原文标注，均需产品/研发/测试共同复核。",
    "推导问题只用于深度评测，人工批准前不作为必检缺陷。",
  ],
};
await writeJson(path.join(outputRoot, "manifest.json"), manifest);
await writeJson(path.join(evaluatorRoot, "manifest.json"), {
  dataset_id: "RA-EVALUATOR-CALIBRATION-SMART-SHOPPING-V1.1",
  dataset_version: "1.1.0-candidate", source_document_sha256: sourceSha256,
  sample_count: calibrationSamples.length, code_samples: calibrationSamples.filter((item) => item.evaluator_kind === "code").length,
  llm_judge_samples: calibrationSamples.filter((item) => item.evaluator_kind === "llm_judge").length,
  expected_distribution: {
    PASS: calibrationSamples.filter((item) => item.expected.verdict === "PASS").length,
    FAIL: calibrationSamples.filter((item) => item.expected.verdict === "FAIL").length,
  },
  annotation_status: "mixed_controlled_and_pending_human_review",
  leakage_rule: "执行 Evaluator 时只传 input；expected 与 mutation 只用于事后计分。",
});
await writeJson(path.join(mutationRoot, "manifest.json"), {
  dataset_id: "RA-MUTATION-SMART-SHOPPING-V1.1", dataset_version: "1.0.0-candidate",
  source_document_sha256: sourceSha256, sample_count: mutationManifest.length,
  annotation_status: "pending_human_review", contamination_control: "变异定义和预期不得传给需求分析 Agent。",
});

process.stdout.write(JSON.stringify({ outputRoot, evaluatorRoot, mutationRoot, manifest }, null, 2));
