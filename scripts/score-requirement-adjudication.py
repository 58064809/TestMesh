"""Summarize a completed independent requirement review_template.csv offline."""

import argparse
import csv
import hashlib
import io
import json
import math
import statistics
from collections import Counter, defaultdict
from pathlib import Path


COVERAGE = {"full", "partial", "missing", "not_applicable"}
ISSUES = {"valid_issue", "invalid_issue", "duplicate_issue"}
ERRORS = {"incorrect", "unsupported"}
REQUIREMENTS = {"valid_requirement", "invalid_requirement", "duplicate_requirement"}
CLAIMS = {"valid_claim", *ERRORS}
EVIDENCE = {"evidence_supported", "evidence_unsupported"}
COLUMNS = {"review_group", "run_id", "reference_id", "reference_semantics", "output_id", "judgment", "severity"}
REFERENCE_COLUMNS = {"reference_id", "reference_semantics", "reference_type"}
CRITICAL = {"P0", "CRITICAL", "严重", "致命"}
MIN_RATES = {
    "requirement_precision", "requirement_recall", "finding_precision", "finding_recall", "evidence_support", "success_rate",
}
MAX_COUNTS = {"claim_errors", "duplicate_findings", "tokens_per_attempt", "elapsed_ms_per_attempt"}
OUTPUT_LABELS = {"requirements": REQUIREMENTS, "findings": ISSUES, "claims": CLAIMS}


def record_once(entries, key, value, line):
    if key in entries and entries[key] != value:
        raise ValueError(f"row {line}: conflicting adjudications for {key}")
    entries[key] = value


def rate(numerator, denominator):
    return numerator / denominator if denominator else None


def load_reference(path):
    data = path.read_bytes()
    references = {}
    types = {}
    with io.StringIO(data.decode("utf-8-sig"), newline="") as source:
        reader = csv.DictReader(source)
        absent = REFERENCE_COLUMNS.difference(reader.fieldnames or [])
        if absent:
            raise ValueError(f"reference CSV is missing columns: {', '.join(sorted(absent))}")
        for row in reader:
            ref = (row["reference_id"] or "").strip()
            semantics = (row["reference_semantics"] or "").strip()
            category = (row["reference_type"] or "").strip()
            if not ref or not semantics or ref in references:
                raise ValueError(f"reference row {reader.line_num}: ID and semantics are required and IDs must be unique")
            if category not in {"obligation", "open_issue", "risk", "finding"}:
                raise ValueError(f"reference row {reader.line_num}: invalid reference_type")
            references[ref] = semantics
            types[ref] = category
    if not references:
        raise ValueError("the reference CSV contains no applicable requirements or risks")
    return references, types, hashlib.sha256(data).hexdigest()


def summarize(path, frozen_references=None, *, formal=False):
    runs = defaultdict(lambda: {
        "coverage": {}, "coverage_outputs": {}, "outputs": {}, "issues": {}, "evidence": {}, "errors": set(), "critical": set(),
    })
    labels = COVERAGE | ISSUES | ERRORS
    if formal:
        labels |= REQUIREMENTS | CLAIMS | EVIDENCE
    reference_semantics = {}
    with path.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source)
        absent = COLUMNS.difference(reader.fieldnames or [])
        if absent:
            raise ValueError(f"missing columns: {', '.join(sorted(absent))}")
        for row in reader:
            line = reader.line_num
            group, run, reference, semantics, output, label, severity = (
                (row[field] or "").strip() for field in (
                    "review_group", "run_id", "reference_id", "reference_semantics", "output_id", "judgment", "severity"
                )
            )
            label = label.lower()
            if not group or not run or label not in labels:
                raise ValueError(f"row {line}: review_group, run_id and a supported judgment are required")
            data = runs[group, run]
            if label in COVERAGE:
                if not reference or not semantics:
                    raise ValueError(f"row {line}: coverage requires a frozen reference ID and its semantics")
                if frozen_references is not None:
                    if reference not in frozen_references:
                        raise ValueError(f"row {line}: unknown reference: {reference}")
                    if semantics != frozen_references[reference]:
                        raise ValueError(f"row {line}: changed semantics: {reference}")
                    if label == "not_applicable":
                        raise ValueError(f"row {line}: the frozen reference is applicable: {reference}")
                    if label in {"full", "partial"} and not output:
                        raise ValueError(f"row {line}: full and partial coverage require output_id")
                record_once(reference_semantics, reference, semantics, line)
                record_once(data["coverage"], reference, label, line)
                if formal:
                    record_once(data["coverage_outputs"], reference, output, line)
            elif not output:
                raise ValueError(f"row {line}: issue and claim adjudication require output_id")
            else:
                if formal:
                    dictionary = data["evidence"] if label in EVIDENCE else data["outputs"]
                    record_once(dictionary, output, label, line)
                if label in ISSUES:
                    record_once(data["issues"], output, label, line)
                elif label in ERRORS:
                    data["errors"].add((output, label))
            if severity.upper() in CRITICAL and label in ERRORS | {
                "missing", "partial", "invalid_issue", "invalid_requirement", "evidence_unsupported",
            }:
                data["critical"].add((reference, output, label))

    if not runs and not formal:
        raise ValueError("the template contains no adjudications")
    summaries = []
    frozen_by_group = {}
    for (group, run), data in sorted(runs.items()):
        if frozen_references is not None:
            missing = frozen_references.keys() - data["coverage"].keys()
            if missing:
                raise ValueError(f"{group}/{run}: missing: {', '.join(sorted(missing))}")
        applicability = {key: label != "not_applicable" for key, label in data["coverage"].items()}
        record_once(frozen_by_group, group, applicability, f"{group}/{run}")
        coverage = Counter(data["coverage"].values())
        issues = Counter(data["issues"].values())
        applicable = sum(applicability.values())
        issue_count = sum(issues.values())
        summaries.append({
            "group": group, "run": run,
            "applicable_references": applicable,
            "reference_judgments": data["coverage"],
            "coverage_judgments": dict(sorted(coverage.items())),
            "full_coverage_rate": rate(coverage["full"], applicable),
            "weighted_coverage_rate": rate(coverage["full"] + 0.5 * coverage["partial"], applicable),
            "issue_judgments": dict(sorted(issues.items())),
            "adjudicated_issue_precision": rate(issues["valid_issue"], issue_count),
            "claim_error_counts": dict(sorted(Counter(label for _, label in data["errors"]).items())),
            **({"coverage_outputs": data["coverage_outputs"], "output_judgments": data["outputs"],
                "evidence_judgments": data["evidence"]} if formal else {}),
            "critical_records": [
                {"reference_id": ref or None, "output_id": output or None, "judgment": label}
                for ref, output, label in sorted(data["critical"])
            ],
        })
    group_counts = Counter(group for group, _ in runs)
    return {"runs_per_group": dict(sorted(group_counts.items())), "runs": summaries}


def required_text(record, field, context):
    value = record.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{context}.{field} must be recorded")
    return value.strip()


def sha256_field(record, field, context):
    value = required_text(record, field, context)
    if len(value) != 64 or any(character not in "0123456789abcdef" for character in value):
        raise ValueError(f"{context}.{field} must be a lowercase SHA-256")
    return value


def checked_number(record, field, context, *, integer=False):
    value = record.get(field)
    if (type(value) not in (int, float) or not math.isfinite(value) or value < 0
            or (integer and type(value) is not int)):
        raise ValueError(f"{context}.{field} must be a nonnegative {'integer' if integer else 'number'}")
    return value


def load_acceptance(path, reference_hash, reference_types):
    payload = path.read_bytes()
    manifest = json.loads(payload)
    if not isinstance(manifest, dict) or not all(isinstance(manifest.get(key), dict) for key in ("reference", "thresholds")):
        raise ValueError("acceptance manifest requires reference approval and thresholds objects")
    for field in ("experiment_id", "release_group"):
        required_text(manifest, field, "acceptance")
    configuration_hash = sha256_field(manifest, "configuration_sha256", "acceptance")
    approval = manifest["reference"]
    for field in ("approval_id", "approved_by", "version"):
        required_text(approval, field, "reference")
    if sha256_field(approval, "sha256", "reference") != reference_hash:
        raise ValueError("reference SHA-256 does not match the approved manifest")
    thresholds = manifest["thresholds"]
    has_finding_reference = any(kind != "obligation" for kind in reference_types.values())
    required_rates = MIN_RATES if has_finding_reference else MIN_RATES - {"finding_precision", "finding_recall"}
    provided_rates = {name for name in MIN_RATES if f"min_{name}" in thresholds}
    for name in sorted(required_rates | provided_rates):
        if checked_number(thresholds, f"min_{name}", "thresholds") > 1:
            raise ValueError(f"thresholds.min_{name} must be within [0, 1]")
    for name in sorted(MAX_COUNTS):
        checked_number(thresholds, f"max_{name}", "thresholds", integer=True)
    if not has_finding_reference or "max_invalid_findings" in thresholds:
        checked_number(thresholds, "max_invalid_findings", "thresholds", integer=True)
    if not checked_number(thresholds, "min_attempts", "thresholds", integer=True):
        raise ValueError("thresholds.min_attempts must be positive")
    if "max_requirement_recall_spread" in thresholds:
        if checked_number(thresholds, "max_requirement_recall_spread", "thresholds") > 1:
            raise ValueError("thresholds.max_requirement_recall_spread must be within [0, 1]")
    attempts = manifest.get("attempts")
    if not isinstance(attempts, list) or not attempts:
        raise ValueError("acceptance manifest requires a frozen attempt roster")
    ids = set()
    for attempt in attempts:
        if not isinstance(attempt, dict):
            raise ValueError("each attempt must be an object")
        run = required_text(attempt, "run_id", "attempt")
        group = required_text(attempt, "group", run)
        attempt_hash = sha256_field(attempt, "configuration_sha256", run)
        if group == manifest["release_group"] and attempt_hash != configuration_hash:
            raise ValueError(f"{run}: configuration SHA-256 does not match the frozen release configuration")
        if run in ids or attempt.get("status") not in {"succeeded", "failed"}:
            raise ValueError(f"{run}: attempt IDs must be unique and status succeeded or failed")
        ids.add(run)
        if "tokens" not in attempt or attempt["tokens"] is not None:
            checked_number(attempt, "tokens", run, integer=True)
        checked_number(attempt, "elapsed_ms", run, integer=True)
        inventory = []
        for kind in OUTPUT_LABELS:
            outputs = attempt.get(kind)
            if not isinstance(outputs, list) or any(not isinstance(item, str) or not item.strip() for item in outputs):
                raise ValueError(f"{run}: explicit {kind} inventory of output IDs required")
            inventory.extend(outputs)
        if len(inventory) != len(set(inventory)) or (attempt["status"] == "failed" and inventory):
            raise ValueError(f"{run}: output IDs must be unique; failed attempts cannot contain reviewed inventory")
    return manifest, hashlib.sha256(payload).hexdigest()


def accepted_output_counts(row, attempt, reference_types):
    judgments = row["output_judgments"]
    evidence = row["evidence_judgments"]
    inventory = {item: kind for kind in OUTPUT_LABELS for item in attempt[kind]}
    run = attempt["run_id"]
    for name, actual in (("output", judgments), ("evidence", evidence)):
        missing = set(inventory) - set(actual)
        unknown = set(actual) - set(inventory)
        if missing:
            raise ValueError(f"{run}: missing {name} judgments: {', '.join(sorted(missing))}")
        if unknown:
            raise ValueError(f"{run}: unknown {name} output IDs: {', '.join(sorted(unknown))}")
    for item, label in judgments.items():
        if label not in OUTPUT_LABELS[inventory[item]]:
            raise ValueError(f"{run}/{item}: {label} is invalid for {inventory[item]}")
    for ref, status in row["reference_judgments"].items():
        if status not in {"full", "partial"}:
            continue
        output = row["coverage_outputs"][ref]
        kind, label = ("requirements", "valid_requirement") if reference_types[ref] == "obligation" else ("findings", "valid_issue")
        if inventory.get(output) != kind or (status == "full" and judgments[output] != label):
            raise ValueError(f"{run}/{ref}: coverage output {output} requires a matching {kind} judgment")
    return Counter(judgments.values()), Counter(evidence.values())


def evaluate_negative_controls(controls_file, review_file, manifest):
    raw = controls_file.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if digest != sha256_field(manifest["reference"], "controls_sha256", "reference"):
        raise ValueError("negative control SHA-256 does not match the approved manifest")
    controls = {}
    with io.StringIO(raw.decode("utf-8-sig"), newline="") as source:
        for row in csv.DictReader(source):
            control, semantics = row["control_id"].strip(), row["output_to_check"].strip()
            if not control or not semantics or control in controls:
                raise ValueError("negative control IDs and semantics must be present and unique")
            controls[control] = semantics
    if not controls:
        raise ValueError("approved negative control file is empty")
    attempts = {(a["group"], a["run_id"]): {item for kind in OUTPUT_LABELS for item in a[kind]}
                for a in manifest["attempts"] if a["status"] == "succeeded"}
    judgments = {}
    hits = []
    with review_file.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source)
        if not COLUMNS.issubset(reader.fieldnames or []):
            raise ValueError("negative control review is missing required columns")
        for row in reader:
            group, run, control, semantics, output, judgment = (
                (row[key] or "").strip() for key in ("review_group", "run_id", "reference_id", "reference_semantics", "output_id", "judgment")
            )
            if (group, run) not in attempts or controls.get(control) != semantics:
                raise ValueError(f"row {reader.line_num}: unknown negative control or changed semantics")
            if judgment not in {"control_clear", "control_hit"}:
                raise ValueError(f"row {reader.line_num}: independent negative control judgment required")
            if (judgment == "control_hit" and output not in attempts[group, run]) or (judgment == "control_clear" and output):
                raise ValueError(f"row {reader.line_num}: negative control hit requires a published output ID")
            key = (group, run, control)
            if key in judgments:
                raise ValueError(f"row {reader.line_num}: duplicate negative control judgment {key}")
            judgments[key] = judgment
            if judgment == "control_hit":
                hits.append({"group": group, "run": run, "control": control, "output": output})
    expected = {(group, run, control) for group, run in attempts for control in controls}
    if expected != set(judgments):
        raise ValueError(f"missing negative control judgments: {sorted(expected - set(judgments))}")
    return {"sha256": digest, "judged": len(judgments), "hits": hits,
            "passed": all(row["group"] != manifest["release_group"] for row in hits)}


def formal_acceptance(result, manifest, manifest_hash, reference_types):
    attempts = manifest["attempts"]
    planned_successes = {(a["group"], a["run_id"]): a for a in attempts if a["status"] == "succeeded"}
    reviews = {(row["group"], row["run"]): row for row in result["runs"]}
    if set(reviews) != set(planned_successes):
        missing = sorted(set(planned_successes) - set(reviews))
        extra = sorted(set(reviews) - set(planned_successes))
        raise ValueError(f"adjudicated runs do not match attempt roster; missing={missing}, unexpected={extra}")
    group = manifest["release_group"]
    target = [a for a in attempts if a["group"] == group]
    if not target:
        raise ValueError("release_group is not in the attempt roster")
    unmetered = [a["run_id"] for a in attempts if a["tokens"] is None]
    target_tokens = [a["tokens"] for a in target if a["tokens"] is not None]
    target_metered = len(target_tokens) == len(target)
    references_by_kind = {
        "requirement": [r for r, kind in reference_types.items() if kind == "obligation"],
        "finding": [r for r, kind in reference_types.items() if kind != "obligation"],
    }
    if not references_by_kind["requirement"]:
        raise ValueError("formal acceptance needs obligation references")
    expects_no_findings = not references_by_kind["finding"]
    outputs, evidence = Counter(), Counter()
    positive_coverage = Counter()
    recall_by_run = []
    critical_count = successes = 0
    for key, row in reviews.items():
        attempt = planned_successes[key]
        output_counts, evidence_counts = accepted_output_counts(row, attempt, reference_types)
        if expects_no_findings and output_counts["valid_issue"]:
            raise ValueError(f"{attempt['run_id']}: valid issues contradict the approved no-Finding reference")
        if attempt["group"] != group:
            continue
        successes += 1
        outputs.update(output_counts)
        evidence.update(evidence_counts)
        critical_count += len(row["critical_records"])
        counts = {kind: sum(row["reference_judgments"][r] == "full" for r in refs)
                  for kind, refs in references_by_kind.items()}
        positive_coverage.update(counts)
        recall_by_run.append(counts["requirement"] / len(references_by_kind["requirement"]))
    metrics = {
        "attempts": len(target), "successful_attempts": successes, "success_rate": successes / len(target),
        "requirement_precision": rate(outputs["valid_requirement"], sum(outputs[label] for label in REQUIREMENTS)),
        "finding_precision": rate(outputs["valid_issue"], sum(outputs[label] for label in ISSUES)),
        "evidence_support": rate(evidence["evidence_supported"], evidence.total()),
        "claim_errors": sum(outputs[label] for label in ERRORS | {"invalid_requirement"}),
        "duplicate_findings": outputs["duplicate_issue"],
        "invalid_findings": outputs["invalid_issue"] + outputs["duplicate_issue"], "reviewed_outputs": outputs.total(),
        "critical_errors": critical_count,
        "tokens_per_attempt": max(target_tokens) if target_metered else None,
        "elapsed_ms_per_attempt": max(a["elapsed_ms"] for a in target),
        "total_tokens": sum(target_tokens) if target_metered else None,
        "unmetered_run_ids": unmetered,
        "total_elapsed_ms": sum(a["elapsed_ms"] for a in target),
        "requirement_recall_spread": max(recall_by_run) - min(recall_by_run) if recall_by_run else None,
    }
    for kind, refs in references_by_kind.items():
        metrics[f"{kind}_recall"] = rate(positive_coverage[kind], len(target) * len(refs))
    thresholds = manifest["thresholds"]
    minimum_metrics = MIN_RATES | {"attempts"}
    if expects_no_findings:
        minimum_metrics.remove("finding_recall")
        if metrics["finding_precision"] is None or "min_finding_precision" not in thresholds:
            minimum_metrics.remove("finding_precision")
    failed = [f"min_{name}" for name in sorted(minimum_metrics)
              if metrics[name] is None or metrics[name] < thresholds[f"min_{name}"]]
    maximum_metrics = MAX_COUNTS | ({"invalid_findings"} if "max_invalid_findings" in thresholds else set())
    failed += [f"max_{name}" for name in sorted(maximum_metrics) if metrics[name] is not None and metrics[name] > thresholds[f"max_{name}"]]
    if unmetered:
        failed.append("metering_incomplete")
    if "max_requirement_recall_spread" in thresholds:
        spread = metrics["requirement_recall_spread"]
        if spread is None or spread > thresholds["max_requirement_recall_spread"]:
            failed.append("max_requirement_recall_spread")
    if critical_count:
        failed.append("no_critical_errors")
    return {
        "kind": "formal_evaluation", "passed": not failed, "failed_checks": failed, "metrics": metrics,
        "experiment_id": manifest["experiment_id"], "configuration_sha256": manifest["configuration_sha256"],
        "acceptance_manifest_sha256": manifest_hash, "reference": manifest["reference"],
        "release_group": group, "thresholds": thresholds,
    }


def paired_gate(result, baseline, harness, risk_refs):
    groups = {label: [row for row in result["runs"] if row["group"] == label] for label in (baseline, harness)}
    if baseline == harness or any(len(rows) != 3 for rows in groups.values()):
        raise ValueError("the gate requires two distinct groups with exactly three adjudicated runs each")
    if len({row["run"] for rows in groups.values() for row in rows}) != 6:
        raise ValueError("the six execution IDs must be distinct")
    available = [set(key for key, label in row["reference_judgments"].items() if label != "not_applicable")
                 for rows in groups.values() for row in rows]
    if not risk_refs or not set(risk_refs) <= available[0] or any(refs != available[0] for refs in available):
        raise ValueError("the gate requires the same applicable references and nonempty adjudicated risk IDs")
    risk_refs = set(risk_refs)
    metrics = {label: {
        "median_coverage": statistics.median(row["full_coverage_rate"] for row in rows),
        "median_risk_recall": statistics.median(sum(row["reference_judgments"][key] == "full" for key in risk_refs) / len(risk_refs) for row in rows),
        "critical_errors": sum(len(row["critical_records"]) for row in rows),
    } for label, rows in groups.items()}
    actual, expected = metrics[harness], metrics[baseline]
    return {"metrics": metrics, "passed": actual["median_coverage"] >= expected["median_coverage"]
            and actual["median_risk_recall"] >= expected["median_risk_recall"] and actual["critical_errors"] == 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("review_csv", type=Path)
    parser.add_argument("--baseline", help="direct-model group")
    parser.add_argument("--harness", help="TestMesh group")
    parser.add_argument("--risk-ref", action="append", default=[], help="optional assertion of the complete frozen risk ID set")
    parser.add_argument("--reference-csv", type=Path, help="frozen reference IDs, semantics and types")
    parser.add_argument("--acceptance-manifest", type=Path, help="recorded approval, complete attempt roster and formal thresholds")
    parser.add_argument("--control-csv", type=Path, help="approved negative-control IDs and meanings")
    parser.add_argument("--control-review-csv", type=Path, help="completed negative-control review for each successful attempt")
    args = parser.parse_args()
    try:
        check_gate = bool(args.baseline or args.harness or args.risk_ref)
        if args.acceptance_manifest and check_gate:
            raise ValueError("choose formal acceptance or a historical relative comparison")
        if check_gate and not args.reference_csv:
            raise ValueError("--reference-csv is required for the paired gate")
        if args.acceptance_manifest and not args.reference_csv:
            raise ValueError("--reference-csv is required for formal acceptance")
        if (args.control_csv or args.control_review_csv) and not args.acceptance_manifest:
            raise ValueError("negative controls require formal acceptance")
        references, reference_types, reference_hash = load_reference(args.reference_csv) if args.reference_csv else (None, {}, None)
        result = summarize(args.review_csv, references, formal=bool(args.acceptance_manifest))
        if check_gate:
            risk_refs = {ref for ref, kind in reference_types.items() if kind == "risk"}
            if args.risk_ref and set(args.risk_ref) != risk_refs:
                raise ValueError("risk IDs must match the frozen reference")
            result["gate"] = {
                **paired_gate(result, args.baseline, args.harness, risk_refs),
                "kind": "relative_comparison",
                "release_authority": False,
                "reference_sha256": reference_hash,
                "risk_reference_ids": sorted(risk_refs),
            }
        if args.acceptance_manifest:
            manifest, manifest_hash = load_acceptance(args.acceptance_manifest, reference_hash, reference_types)
            acceptance = formal_acceptance(result, manifest, manifest_hash, reference_types)
            if "controls_sha256" in manifest["reference"] or args.control_csv or args.control_review_csv:
                if not args.control_csv or not args.control_review_csv:
                    raise ValueError("approved negative controls require --control-csv and --control-review-csv")
                checks = evaluate_negative_controls(args.control_csv, args.control_review_csv, manifest)
                acceptance["negative_controls"] = checks
                if not checks["passed"]:
                    acceptance["failed_checks"].append("negative_controls")
                    acceptance["passed"] = False
            result["acceptance"] = acceptance
    except (OSError, UnicodeError, csv.Error, KeyError, ValueError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=True, indent=2))
    if any(result.get(key, {}).get("passed") is False for key in ("gate", "acceptance")):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
