import csv
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
EXPORTER = ROOT / "scripts/export-ra04-adjudication.py"
SCORER = ROOT / "scripts/score-requirement-adjudication.py"
RUN = ROOT / "evaluation/results/ra04-v12-bus-20261207"
REFERENCES = ROOT / "evaluation/datasets/requirement_analysis/bus_demo_v1"


def fingerprint(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def write_rows(path, values):
    with path.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=values[0].keys())
        writer.writeheader()
        writer.writerows(values)


def rows(path):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def export(run, output, *options):
    return subprocess.run([
        sys.executable, str(EXPORTER), str(run), "--reference-csv", str(REFERENCES / "reference-candidate-v2.csv"),
        "--control-csv", str(REFERENCES / "reference-controls-v2.csv"), "--output", str(output), *options,
    ], capture_output=True, text=True, check=False)


class EvidenceExportTests(unittest.TestCase):
    def make_comparison(self, run):
        original = json.loads((RUN / "candidate.json").read_bytes())
        trace = original["observability"]
        report = run / "C-1.report.md"
        report.write_text("# 需求评审\n- 事项一（证据 1）\n\n- 事项二（证据 2）\n", encoding="utf-8")
        write_json(run / "evidence-index.json", original["result"]["sources"])
        configs = [{"group": group, "model": "gpt-6.2-sol", "configurationSha256": hashlib.sha256(group.encode()).hexdigest()}
                   for group in ("B", "C", "L")]
        attempts = [{"config": config, "repeat": repeat, "runId": f'{config["group"]}-run-{repeat}'}
                    for repeat in (1, 2) for config in configs]
        write_json(run / "manifest.json", {
            "groups": configs, "repeats": 2, "attempts": attempts,
            "modelOptions": {"reasoningEffort": "medium"},
            "evidenceIndexSha256": fingerprint(run / "evidence-index.json"),
            "independentReference": [{"path": name, "sha256": fingerprint(REFERENCES / name)}
                                     for name in ("reference-candidate-v2.csv", "reference-controls-v2.csv")],
        })
        records = []
        for planned in attempts[:3]:
            config = planned["config"]
            group = config["group"]
            common = {**config, "id": f"{group}-1", "repeat": 1, "runId": planned["runId"], "ref": trace, "elapsedMs": 200}
            if group == "L":
                record = {**common, "failed": True, "usage": None, "calls": None, "error": "provider quota"}
                write_json(run / "L-1.error.json", record)
                records.append(record)
                continue
            if group == "B":
                runtime = {**original["runtimeEvidence"], "runId": planned["runId"], "openReviewEnabled": True,
                           "evidenceIndexSha256": fingerprint(run / "evidence-index.json"),
                           "reasoningEffort": {"openReview": "medium", "extraction": "medium"}}
                runtime["llm"] = {**runtime["llm"], "model": config["model"]}
                usage = {key: runtime["llm"][key] for key in ("inputTokens", "outputTokens", "totalTokens")}
                calls = runtime["llm"]["callCount"]
                report_path = run / "B-1.report.md"
                shutil.copyfile(RUN / "report.md", report_path)
                artifact = run / "B-1.candidate.json"
                write_json(artifact, {**common, "usage": usage, "calls": calls, "candidate": original["result"],
                                      "stages": {"analysisId": original["analysisId"], "observability": trace, "runtimeEvidence": runtime}})
            else:
                report_path = report
                artifact = run / "C-1.freeform-output.json"
                usage, calls = {"inputTokens": 50, "outputTokens": 25, "totalTokens": 75}, 1
                write_json(artifact, {**common, "usage": usage, "calls": calls, "text": report.read_bytes().decode("utf-8")})
            record = {**common, "usage": usage, "calls": calls, "artifacts": {
                report_path.name: fingerprint(report_path), artifact.name: fingerprint(artifact)}}
            write_json(run / f"{group}-1.unscored.json", record)
            records.append(record)
        write_json(run / "summary.json", {"completed": 2, "results": records})
        inventory = run / "direct-inventory.json"
        write_json(inventory, {"C-run-1": {"reviewer": "controlled-independent-review", "report_sha256": fingerprint(report),
                   "assets": [{"kind": "requirements", "from_line": 2, "to_line": 2},
                              {"kind": "findings", "from_line": 4, "to_line": 4}],
                   "exclusions": [{"from_line": 1, "to_line": 1, "reason": "仅为报告标题"}]}})
        return inventory

    def test_comparison_export_includes_raw_line_locators_and_the_full_frozen_attempt_roster(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            inventory = self.make_comparison(run)
            output = run / "workbook"
            result = export(run, output, "--comparison", "--direct-inventory", str(inventory))
            self.assertEqual(result.returncode, 0, result.stderr)
            payload = json.loads((output / "evaluation-input.json").read_bytes())
            self.assertEqual(len(payload["attempts"]), 6)
            self.assertEqual([attempt["status"] for attempt in payload["attempts"]],
                             ["succeeded", "succeeded", "failed", "incomplete", "incomplete", "incomplete"])
            self.assertIsNone(payload["attempts"][2]["tokens"])
            self.assertNotIn("thresholds", payload)
            review = rows(output / "review.csv")
            self.assertTrue(all(not row["judgment"] for row in review))
            direct = next(row for row in review if row["output_id"] == "DIRECT-L2-L2")
            self.assertEqual(direct["artifact_path"], "C-1.report.md#L2")
            self.assertEqual(direct["output_text"], "- 事项一（证据 1）")
            excluded = next(row for row in rows(output / "auxiliary.csv") if row["review_section"] == "direct_excluded")
            self.assertEqual(excluded["artifact_path"], "C-1.report.md#L1")
            self.assertIn("仅为报告标题", excluded["review_notes"])
            self.assertTrue(any(row["artifact_path"].startswith("B-1.candidate.json#/candidate/requirements/") for row in review))
            self.assertEqual({row["run_id"] for row in rows(output / "negative-controls.csv")}, {"B-run-1", "C-run-1"})
            self.assertEqual({row["run_id"] for row in rows(output / "review-effort.csv")}, {"B-run-1", "C-run-1"})

    def test_comparison_workbook_remains_compatible_with_existing_formal_scorer(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            inventory = self.make_comparison(run)
            output = run / "workbook"
            result = export(run, output, "--comparison", "--direct-inventory", str(inventory))
            self.assertEqual(result.returncode, 0, result.stderr)
            attempts = json.loads((output / "evaluation-input.json").read_bytes())["attempts"]
            review, controls = rows(output / "review.csv"), rows(output / "negative-controls.csv")
            labels = {(attempt["run_id"], output_id): label for attempt in attempts
                      for kind, label in (("requirements", "valid_requirement"), ("findings", "valid_issue"), ("claims", "valid_claim"))
                      for output_id in attempt[kind]}
            for row in review:
                row["judgment"] = {"reference_coverage": "missing", "evidence": "evidence_supported"}.get(row["review_section"])
                if row["judgment"] is None:
                    row["judgment"] = labels[row["run_id"], row["output_id"]]
            for row in controls:
                row["judgment"] = "control_clear"
            reference_path, controls_path = (REFERENCES / f"reference-{kind}-v2.csv" for kind in ("candidate", "controls"))
            acceptance = run / "acceptance.json"
            thresholds = dict.fromkeys(("min_requirement_precision", "min_requirement_recall", "min_finding_precision",
                                        "min_finding_recall", "min_evidence_support", "min_success_rate"), 0.1)
            thresholds.update(min_attempts=1, max_claim_errors=0, max_duplicate_findings=0,
                              max_tokens_per_attempt=200000, max_elapsed_ms_per_attempt=1000)
            manifest = {"experiment_id": "controlled-fixture", "configuration_sha256": attempts[0]["configuration_sha256"],
                        "release_group": "B", "thresholds": thresholds, "attempts": attempts,
                        "reference": {"approval_id": "fixture-only", "approved_by": "fixture", "version": "v2",
                                      "sha256": fingerprint(reference_path), "controls_sha256": fingerprint(controls_path)}}
            write_rows(output / "review.csv", review)
            write_rows(output / "negative-controls.csv", controls)
            command = [sys.executable, str(SCORER), str(output / "review.csv"), "--reference-csv", str(reference_path),
                       "--control-csv", str(controls_path), "--control-review-csv", str(output / "negative-controls.csv"),
                       "--acceptance-manifest", str(acceptance)]
            write_json(acceptance, manifest)
            blocked = subprocess.run(command, capture_output=True, text=True, check=False)
            self.assertEqual(blocked.returncode, 2)
            for attempt in attempts:
                if attempt["status"] == "incomplete":
                    attempt.update(status="failed", tokens=1, elapsed_ms=1)
            write_json(acceptance, manifest)
            evaluated = subprocess.run(command, capture_output=True, text=True, check=False)
            self.assertEqual(evaluated.returncode, 1, evaluated.stderr)
            outcome = json.loads(evaluated.stdout)["acceptance"]
            self.assertEqual(outcome["metrics"]["success_rate"], 0.5)
            self.assertIn("min_requirement_recall", outcome["failed_checks"])
            self.assertIn("metering_incomplete", outcome["failed_checks"])

    def test_comparison_export_refuses_unfrozen_artifacts_and_direct_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            inventory = self.make_comparison(run)
            output = run / "workbook"
            saved = json.loads(inventory.read_bytes())
            saved["C-run-1"]["assets"][1]["to_line"] = 5
            write_json(inventory, saved)
            result = export(run, output, "--comparison", "--direct-inventory", str(inventory))
            self.assertEqual(result.returncode, 2)
            self.assertIn("invalid Direct report line interval", result.stderr)
            saved["C-run-1"]["assets"][1]["to_line"] = 4
            write_json(inventory, saved)
            (run / "B-1.report.md").write_text("tampered", encoding="utf-8")
            result = export(run, output, "--comparison", "--direct-inventory", str(inventory))
            self.assertEqual(result.returncode, 2)
            self.assertIn("artifact SHA-256 mismatch", result.stderr)
            self.assertFalse(output.exists())

    def test_comparison_export_rejects_omitted_or_overlapping_direct_lines(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            inventory = self.make_comparison(run)
            output = run / "workbook"
            original = json.loads(inventory.read_bytes())
            for assets, exclusions, error in (
                (original["C-run-1"]["assets"][:-1], original["C-run-1"]["exclusions"], "unreviewed Direct lines: 4"),
                (original["C-run-1"]["assets"], [{"from_line": 1, "to_line": 2, "reason": "title"}], "overlapping Direct report line ranges"),
                (original["C-run-1"]["assets"], [{"from_line": 1, "to_line": 1, "reason": " "}], "Direct exclusion requires a reason"),
            ):
                draft = {"C-run-1": {**original["C-run-1"], "assets": assets, "exclusions": exclusions}}
                write_json(inventory, draft)
                result = export(run, output, "--comparison", "--direct-inventory", str(inventory))
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(error, result.stderr)
                self.assertFalse(output.exists())

    def test_v12_outputs_and_evidence_are_reviewable_without_signing_off(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "workbook"
            process = export(RUN, output)
            self.assertEqual(process.returncode, 0, process.stderr)
            candidate = json.loads((RUN / "candidate.json").read_bytes())
            manifest = json.loads((RUN / "manifest.json").read_bytes())
            inventory = json.loads((output / "evaluation-input.json").read_bytes())
            attempt = inventory["attempt"]
            self.assertEqual(inventory["status"], "pending_independent_human_review")
            self.assertNotIn("approval_id", inventory)
            self.assertEqual(attempt["run_id"], manifest["runId"])
            self.assertEqual(attempt["configuration_sha256"], manifest["configuration_sha256"])
            self.assertEqual(inventory["trace_id"], manifest["traceId"])
            self.assertEqual(set(attempt["requirements"]), {asset["id"] for asset in candidate["result"]["requirements"]})
            self.assertTrue({asset["id"] for asset in candidate["result"]["open_questions"]} <= set(attempt["findings"]))
            self.assertTrue({asset["id"] for asset in candidate["result"]["business_rules"]} <= set(attempt["claims"]))
            review = rows(output / "review.csv")
            self.assertTrue(all(not row["judgment"] for row in review))
            self.assertEqual(
                {row["output_id"] for row in review if row["review_section"] == "evidence"},
                set(attempt["requirements"] + attempt["findings"] + attempt["claims"]),
            )
            aux = rows(output / "auxiliary.csv")
            self.assertEqual(
                {row["output_id"] for row in aux if row["review_section"] == "finding_verification"},
                {asset["id"] for asset in candidate["runtimeEvidence"]["reviewFindings"]},
            )
            self.assertTrue(any(row["review_section"] == "finding_discovery" for row in aux))
            self.assertTrue(any(row["review_section"] == "open_review_note" for row in aux))
            self.assertTrue(any(row["review_section"] == "source_evidence" for row in aux))
            self.assertEqual(len(rows(output / "negative-controls.csv")), len(rows(REFERENCES / "reference-controls-v2.csv")))
            self.assertEqual(inventory["sha256"]["candidate"], hashlib.sha256((RUN / "candidate.json").read_bytes()).hexdigest())
            repeat = export(RUN, output)
            self.assertNotEqual(repeat.returncode, 0)

    def test_refuses_a_trace_mismatch_before_creating_review_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("manifest", "outcome", "candidate", "model-calls"):
                shutil.copyfile(RUN / f"{name}.json", root / f"{name}.json")
            candidate = json.loads((root / "candidate.json").read_bytes())
            candidate["observability"]["traceId"] = "mismatched"
            (root / "candidate.json").write_text(json.dumps(candidate), encoding="utf-8")
            output = root / "workbook"
            result = export(root, output)
            self.assertEqual(result.returncode, 2)
            self.assertIn("trace provenance must agree", result.stderr)
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
