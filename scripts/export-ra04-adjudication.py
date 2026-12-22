"""Build independent review worksheets from recorded RA04 attempts."""

import argparse
import csv
import hashlib
import json
import re
from pathlib import Path


FIELDS = [
    "review_group", "run_id", "reference_id", "reference_semantics", "output_id", "judgment", "severity",
    "review_section", "artifact_path", "output_text", "source_refs", "source_evidence", "output_json", "review_notes",
]
CLAIM_SECTIONS = ("features", "actors", "business_rules", "flows", "states", "constraints", "exceptions")


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def csv_rows(path):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def write_rows(path, base, rows):
    with path.open("x", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows({**base, **row} for row in rows)


def projection_ids(finding, questions):
    return [question["id"] for question in questions
            if question["description"].split("\n", 1)[0] == finding["title"]
            and f"待确认：{finding['clarification_question']}" in question["description"]
            and question["source_refs"] == finding["evidence_refs"]]


def reference_rows(reference):
    return [{"reference_id": item["reference_id"], "reference_semantics": item["reference_semantics"],
             "review_section": "reference_coverage", "artifact_path": reference.name} for item in csv_rows(reference)]


def control_rows(controls):
    return [{"review_section": "negative_control", "reference_id": item["control_id"],
             "reference_semantics": item["output_to_check"], "source_refs": item["source"],
             "review_notes": item["expected_review"], "artifact_path": controls.name,
             "output_json": json.dumps(item, ensure_ascii=False, sort_keys=True)} for item in csv_rows(controls)]


def build_workbook(run, reference, controls, group, output):
    paths = {name: run / f"{name}.json" for name in ("manifest", "outcome", "candidate", "model-calls")}
    paths.update({"reference": reference, "controls": controls})
    for name in ("discovery", "verification", "first-extraction", "fact-recovery", "requirement-model", "coverage-ledger",
                 "service-manifest", "skill-input-observation"):
        path = run / f"{name}.json"
        if path.is_file():
            paths[name] = path
    manifest, outcome, candidate, calls = (json.loads(paths[name].read_bytes()) for name in (
        "manifest", "outcome", "candidate", "model-calls",
    ))
    runtime = candidate["runtimeEvidence"]
    run_id = manifest["runId"]
    trace_id = manifest["traceId"]
    if outcome["status"] != "succeeded" or not (
        run_id == outcome["runId"] == runtime["runId"]
        and trace_id == outcome["traceId"] == candidate["observability"]["traceId"] == calls["traceId"]
        and outcome["analysisId"] == candidate["analysisId"]
    ):
        raise ValueError("candidate, service outcome and trace provenance must agree")
    if len(calls["calls"]) != outcome["calls"] or calls["recordedUsage"] != outcome["usage"] or calls["unmeteredSpanIds"]:
        raise ValueError("provider metering does not match the saved service outcome")

    formal, auxiliary, inventories = structured_rows(candidate["result"], runtime, paths.get("discovery"))
    attempt = {
        "group": group, "run_id": run_id, "status": outcome["status"], "tokens": outcome["usage"]["totalTokens"],
        "elapsed_ms": outcome["elapsedMs"], "configuration_sha256": manifest["configuration_sha256"], **inventories,
    }
    result = {
        "status": "pending_independent_human_review", "attempt": attempt, "trace_id": trace_id,
        "analysis_id": outcome["analysisId"], "sha256": {name: digest(path) for name, path in paths.items()},
    }
    base = {"review_group": group, "run_id": run_id}
    save_workbook(output, result, [{**base, **row} for row in reference_rows(reference) + formal],
                  [{**base, **row} for row in auxiliary], [{**base, **row} for row in control_rows(controls)])


def structured_rows(document, runtime, discovery_path=None):
    sources = {source["id"]: source for source in document["sources"]}
    formal, auxiliary = [], []
    inventories = {"requirements": [], "findings": [], "claims": []}

    def row(item, section, path, *, output_id=None, source_refs=None, text=None):
        refs = item.get("source_refs", []) if source_refs is None else source_refs
        return {
            "review_section": section, "artifact_path": path, "output_id": output_id or item.get("id", ""),
            "output_text": item.get("description", "") if text is None else text, "source_refs": " ".join(refs),
            "source_evidence": json.dumps([sources.get(ref, {"unresolved_ref": ref}) for ref in refs], ensure_ascii=False),
            "output_json": json.dumps(item, ensure_ascii=False, sort_keys=True),
        }

    def add_formal(item, kind):
        output_id = item["output_id"]
        inventories[kind].append(output_id)
        formal.append(item)
        formal.append({**item, "review_section": "evidence"})

    for section, kind in (("requirements", "requirements"), ("open_questions", "findings"),
                          *((name, "claims") for name in CLAIM_SECTIONS)):
        for index, item in enumerate(document[section]):
            add_formal(row(item, section, f"candidate.json#/result/{section}/{index}"), kind)
    if document.get("summary"):
        add_formal(row(document["summary"], "summary", "candidate.json#/result/summary"), "claims")

    for index, finding in enumerate(runtime.get("reviewFindings", [])):
        item = row(finding, "finding_verification", f"candidate.json#/runtimeEvidence/reviewFindings/{index}",
                   source_refs=finding["evidence_refs"], text=finding["title"])
        projected = projection_ids(finding, document["open_questions"])
        if projected:
            item["review_notes"] = f"已投影到 {' '.join(projected)}"
        auxiliary.append(item)
        classification = (finding.get("assessment") or {}).get("classification")
        if not projected and finding["verification_status"] not in {"rejected_answered", "technical_verification_failed"} and (
            classification in {"conditional_risk", "technical_design"} or not finding["evidence_refs"]
        ):
            add_formal({**item, "review_section": "published_auxiliary_finding"}, "findings")

    for index, contract in enumerate(document.get("contracts", [])):
        for entry_index, entry in enumerate(contract["entries"]):
            locator = {"source_file_id": contract["sourceFileId"], "filename": contract["filename"],
                       "source_sha256": contract["sha256"], "pointer": entry["pointer"]}
            item = row(entry, "contract_entry", f"candidate.json#/result/contracts/{index}/entries/{entry_index}",
                       output_id=f"CONTRACT-{index + 1}-{entry_index + 1}", text=entry["name"])
            add_formal({**item, "source_evidence": json.dumps([locator], ensure_ascii=False)}, "claims")

    for index, note in enumerate(runtime.get("analysisNotes", [])):
        item = row(note, "analysis_note", f"candidate.json#/runtimeEvidence/analysisNotes/{index}",
                   output_id=f"ANALYSIS-NOTE-{index + 1}", text=note["statement"])
        item["source_evidence"] = json.dumps(note["evidence"], ensure_ascii=False)
        auxiliary.append(item)
        section = "recommendation" if note["kind"] == "recommendation" else (
            "derived_rule" if (note.get("audit") or {}).get("verdict") == "entailed" else "derived_rule_needs_review"
        )
        add_formal({**item, "review_section": section}, "claims")

    for pointer, section, entries in (
        ("qualityAudit/coverage", "coverage_ledger", runtime.get("qualityAudit", {}).get("coverage", [])),
        ("qualityAudit/facts", "fact_audit", runtime.get("qualityAudit", {}).get("facts", [])),
        ("qualityAudit/atomicity", "atomicity", runtime.get("qualityAudit", {}).get("atomicity", [])),
        ("qualityAudit/consumability", "consumability", runtime.get("qualityAudit", {}).get("consumability", [])),
        ("qualityAudit/factConflicts", "fact_conflict", runtime.get("qualityAudit", {}).get("factConflicts", [])),
        ("qualityAudit/repairChecks", "atomic_repair_check", runtime.get("qualityAudit", {}).get("repairChecks", [])),
        ("atomicRepairs", "atomic_repair", runtime.get("atomicRepairs", [])),
        ("findingVerificationFailures", "technical_verification", runtime.get("findingVerificationFailures", [])),
        ("reviewChecklist/entries", "checklist", runtime.get("reviewChecklist", {}).get("entries", [])),
        ("factCoverage/gaps", "fact_gap", runtime.get("factCoverage", {}).get("gaps", [])),
        ("skillEvidence", "skill_observation", runtime.get("skillEvidence", [])),
    ):
        for index, item in enumerate(entries):
            item_id = next((item[key] for key in ("statementId", "id", "assetId", "originalId", "candidateId", "rule_id", "skillId") if item.get(key)),
                           f"{section}-{index + 1}")
            auxiliary.append(row(item, section, f"candidate.json#/runtimeEvidence/{pointer}/{index}",
                                 output_id=item_id, text=item.get("text", item.get("reason", item.get("statement", "")))))
    if discovery_path:
        discovery = json.loads(discovery_path.read_bytes())
        for index, item in enumerate(discovery["findings"]):
            auxiliary.append(row(item, "finding_discovery", f"discovery.json#/findings/{index}"))
    for index, source in enumerate(document["sources"]):
        auxiliary.append(row(source, "source_evidence", f"candidate.json#/result/sources/{index}", text=source["excerpt"]))
    for index, note in enumerate(runtime.get("openReviewNotes", [])):
        auxiliary.append(row({"note": note}, "open_review_note", f"candidate.json#/runtimeEvidence/openReviewNotes/{index}",
                             output_id=f"OPEN-REVIEW-{index + 1}", text=note))

    ids = [item for inventory in inventories.values() for item in inventory]
    if not all(ids) or len(set(ids)) != len(ids):
        raise ValueError("scored output IDs must be unique")
    return formal, auxiliary, inventories


def save_workbook(output, payload, formal, auxiliary, controls):
    output.mkdir(parents=True, exist_ok=False)
    write_rows(output / "review.csv", {}, formal)
    write_rows(output / "auxiliary.csv", {}, auxiliary)
    write_rows(output / "negative-controls.csv", {}, controls)
    (output / "evaluation-input.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def freeform_rows(report, inventory):
    reviewer = inventory.get("reviewer") if isinstance(inventory, dict) else None
    if not isinstance(reviewer, str) or not reviewer.strip() or inventory.get("report_sha256") != digest(report):
        raise ValueError(f"{report.name}: a Direct reviewer and matching report SHA-256 are required")
    if not isinstance(inventory.get("assets"), list) or not isinstance(inventory.get("exclusions"), list):
        raise ValueError(f"{report.name}: Direct assets and exclusions must be explicit lists")
    lines = report.read_text(encoding="utf-8").splitlines()
    formal, auxiliary = [], []
    inventories = {"requirements": [], "findings": [], "claims": []}
    used = set()
    for section in ("assets", "exclusions"):
        for selection in inventory[section]:
            start, end = selection["from_line"], selection["to_line"]
            if type(start) is not int or type(end) is not int or not 1 <= start <= end <= len(lines):
                raise ValueError(f"{report.name}: invalid Direct report line interval")
            selected_lines = set(range(start, end + 1))
            if used & selected_lines:
                raise ValueError(f"{report.name}: overlapping Direct report line ranges")
            used.update(selected_lines)
            excerpt = "\n".join(lines[start - 1:end])
            anchor = f"L{start}" if start == end else f"L{start}-L{end}"
            row = {"output_text": excerpt, "artifact_path": f"{report.name}#{anchor}"}
            if section == "exclusions":
                reason = selection.get("reason")
                if not isinstance(reason, str) or not reason.strip():
                    raise ValueError(f"{report.name}: Direct exclusion requires a reason")
                auxiliary.append({**row, "review_section": "direct_excluded", "review_notes": f"{reviewer.strip()} · {reason.strip()}"})
                continue
            kind = selection.get("kind")
            if not excerpt.strip() or kind not in inventories:
                raise ValueError(f"{report.name}: empty or unclassified Direct output")
            output_id = f"DIRECT-L{start}-L{end}"
            row.update(output_id=output_id, review_section=kind, review_notes="证据核对请使用 evidence-index.json 中模型可见的原文。")
            inventories[kind].append(output_id)
            formal.extend([row, {**row, "review_section": "evidence"}])
    missing = [line for line, content in enumerate(lines, start=1) if content.strip() and line not in used]
    if missing:
        detail = ", ".join(map(str, missing[:20])) + (" …" if len(missing) > 20 else "")
        raise ValueError(f"{report.name}: unreviewed Direct lines: {detail}")
    return formal, auxiliary, inventories


def read_json(path):
    return json.loads(path.read_bytes())


def build_comparison(run, reference, controls, output, direct_inventory_path):
    manifest_path = run / "manifest.json"
    manifest = read_json(manifest_path)
    groups = {group["group"]: group for group in manifest["groups"]}
    repeats = manifest["repeats"]
    if (not groups or len(groups) != len(manifest["groups"]) or groups.keys() - {"B", "C", "L", "F"}
            or type(repeats) is not int or not 1 <= repeats <= 3):
        raise ValueError("invalid comparison groups or repetitions")
    planned = {(group, repeat) for group in groups for repeat in range(1, repeats + 1)}
    evidence_path = run / "evidence-index.json"
    if digest(evidence_path) != manifest["evidenceIndexSha256"]:
        raise ValueError("evidence index SHA-256 mismatch")
    control_hash, reference_hash = digest(controls), digest(reference)
    if [item["sha256"] for item in manifest["independentReference"]] != [reference_hash, control_hash]:
        raise ValueError("reference or negative control SHA-256 mismatch")
    summary_path = run / "summary.json"
    summaries = read_json(summary_path)["results"] if summary_path.is_file() else []
    summary_by_id = {row["id"]: row for row in summaries}
    if len(summary_by_id) != len(summaries):
        raise ValueError("comparison summary has duplicate attempt IDs")
    direct_inventory = read_json(direct_inventory_path) if direct_inventory_path else {}
    used_direct = set()
    attempts, formal, auxiliary, negatives = [], [], [], []
    references, negative_controls = reference_rows(reference), control_rows(controls)
    seen_slots, seen_runs = set(), set()
    for planned_attempt in manifest["attempts"]:
        config, repeat, run_id = (planned_attempt[key] for key in ("config", "repeat", "runId"))
        group = config["group"]
        slot = (group, repeat)
        config_hash = config["configurationSha256"]
        if (slot not in planned or slot in seen_slots or not run_id or run_id in seen_runs
                or config != groups[group] or not re.fullmatch(r"[0-9a-f]{64}", config_hash)):
            raise ValueError("invalid frozen attempt identity or configuration")
        seen_slots.add(slot)
        seen_runs.add(run_id)
        name = f"{group}-{repeat}"
        complete_path, failure_path = (run / f"{name}.{state}.json" for state in ("unscored", "error"))
        if complete_path.exists() and failure_path.exists():
            raise ValueError(f"{name}: success and failure artifacts both exist")
        attempt = {"group": group, "run_id": run_id, "configuration_sha256": config_hash, "status": "incomplete",
                   "tokens": None, "elapsed_ms": None, "requirements": [], "findings": [], "claims": []}
        attempts.append(attempt)
        summary = summary_by_id.pop(name, None)
        result_path = complete_path if complete_path.exists() else failure_path
        if not result_path.is_file():
            if summary is not None:
                raise ValueError(f"{name}: summary has no saved attempt artifact")
            continue
        saved = read_json(result_path)
        identity = {**config, "id": name, "repeat": repeat, "runId": run_id}
        if any(saved.get(key) != value for key, value in identity.items()) or (summary is not None and summary != saved):
            raise ValueError(f"{name}: saved attempt disagrees with the frozen roster or summary")
        usage = saved["usage"]
        trace = (saved.get("ref") or {}).get("traceId")
        attempt.update(tokens=usage["totalTokens"] if usage is not None else None, elapsed_ms=saved["elapsedMs"],
                       calls=saved["calls"], trace_id=trace, sha256={result_path.name: digest(result_path)})
        if result_path == failure_path:
            if saved.get("failed") is not True or not saved.get("error"):
                raise ValueError(f"{name}: failed attempt is missing its original error")
            attempt.update(status="failed", error=saved["error"])
            continue
        if saved.get("failed") or not isinstance(trace, str) or not re.fullmatch(r"[0-9a-f]{32}", trace):
            raise ValueError(f"{name}: successful attempt is missing its Phoenix trace")
        report_path = run / f"{name}.report.md"
        asset_path = run / f"{name}.{'freeform-output' if group in {'C', 'F'} else 'candidate'}.json"
        artifact_hashes = {asset.name: digest(asset) for asset in (asset_path, report_path)}
        if artifact_hashes != saved.get("artifacts"):
            raise ValueError(f"{name}: artifact SHA-256 mismatch")
        asset = read_json(asset_path)
        keys = ("ref", "usage", "calls", "elapsedMs")
        if any(asset.get(key) != saved.get(key) for key in (*identity, *keys)):
            raise ValueError(f"{name}: candidate disagrees with the saved attempt")
        if group in {"C", "F"}:
            if asset["text"] != report_path.read_bytes().decode("utf-8") or (group == "C" and saved["calls"] != 1):
                raise ValueError(f"{name}: freeform report or delivery call count disagrees with the saved attempt")
            rows, extra, inventories = freeform_rows(report_path, direct_inventory.get(run_id))
            used_direct.add(run_id)
        else:
            stages = asset["stages"]
            runtime = stages["runtimeEvidence"]
            llm = runtime["llm"]
            reasoning = manifest["modelOptions"]["reasoningEffort"]
            if (runtime["runId"] != run_id or runtime["openReviewEnabled"] != (group == "B")
                    or runtime["evidenceIndexSha256"] != manifest["evidenceIndexSha256"]
                    or runtime["reasoningEffort"] != {"openReview": reasoning, "extraction": reasoning}
                    or stages["observability"]["traceId"] != trace
                    or llm["model"] != config["model"] or llm["callCount"] != saved["calls"]
                    or usage is None or any(llm[key] != usage[key] for key in ("inputTokens", "outputTokens", "totalTokens"))):
                raise ValueError(f"{name}: service mode, run identity or metering is inconsistent")
            rows, extra, inventories = structured_rows(asset["candidate"], runtime)
            for row in rows + extra:
                row["artifact_path"] = row["artifact_path"].replace("candidate.json#/result", f"{asset_path.name}#/candidate", 1)
                row["artifact_path"] = row["artifact_path"].replace("candidate.json#/runtimeEvidence", f"{asset_path.name}#/stages/runtimeEvidence", 1)
            attempt["analysis_id"] = stages["analysisId"]
        attempt.update(status="succeeded", **inventories)
        attempt["sha256"].update(artifact_hashes)
        base = {"review_group": group, "run_id": run_id}
        formal.extend({**base, **row} for row in references + rows)
        auxiliary.extend({**base, **row} for row in extra)
        negatives.extend({**base, **row} for row in negative_controls)
    if seen_slots != planned or summary_by_id or used_direct != direct_inventory.keys():
        raise ValueError("incomplete or inconsistent frozen roster, summary or Direct inventory")
    paths = {"manifest": manifest_path, "evidence_index": evidence_path, "reference": reference, "controls": controls}
    if summary_path.is_file():
        paths["summary"] = summary_path
    if direct_inventory_path:
        paths["direct_inventory"] = direct_inventory_path
    payload = {"status": "pending_independent_human_review", "attempts": attempts,
               "sha256": {name: digest(path) for name, path in paths.items()}}
    save_workbook(output, payload, formal, auxiliary, negatives)
    with (output / "review-effort.csv").open("x", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(["review_group", "run_id", "reviewer", "review_minutes", "splits", "merges", "notes"])
        writer.writerows((attempt["group"], attempt["run_id"]) for attempt in attempts if attempt["status"] == "succeeded")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("--reference-csv", type=Path, required=True)
    parser.add_argument("--control-csv", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--group", default="v12_service")
    parser.add_argument("--comparison", action="store_true", help="read a frozen Direct/Full/Lean comparison directory")
    parser.add_argument("--direct-inventory", type=Path, help="independent Direct output inventory with report line ranges")
    args = parser.parse_args()
    try:
        if args.comparison:
            build_comparison(args.run_dir, args.reference_csv, args.control_csv, args.output, args.direct_inventory)
        else:
            if args.direct_inventory:
                raise ValueError("--direct-inventory requires --comparison")
            build_workbook(args.run_dir, args.reference_csv, args.control_csv, args.group, args.output)
    except (ValueError, KeyError, TypeError, OSError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
