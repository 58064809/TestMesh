import csv
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCORER = Path(__file__).resolve().parents[1] / "scripts/score-requirement-adjudication.py"
FIELDS = ["review_group", "run_id", "reference_id", "reference_semantics", "output_id", "judgment", "severity"]


class AdjudicationGateTests(unittest.TestCase):
    def run_gate(self, *, include_obligation=True, use_reference=True, change_meaning=False,
                 exempt_obligation=False, cite_output=True, lower_harness_coverage=False,
                 summary_only=False, risk_refs=(), reuse_run_ids=False):
        with tempfile.TemporaryDirectory() as directory:
            reference = Path(directory) / "reference.csv"
            reference.write_text(
                "reference_id,reference_semantics,reference_type\nRULE-1,Confirmed obligation,obligation\n"
                "RISK-1,Confirmed risk,risk\nRISK-2,Second risk,risk\n",
                encoding="utf-8",
            )
            review = Path(directory) / "review.csv"
            cases = [("RISK-1", "Confirmed risk"), ("RISK-2", "Second risk")]
            if include_obligation:
                cases.append(("RULE-1", "Altered meaning" if change_meaning else "Confirmed obligation"))
            with review.open("w", encoding="utf-8", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow(FIELDS)
                for group in ("Direct", "TestMesh"):
                    for run in range(3):
                        for ref, meaning in cases:
                            judgment = "full"
                            if ref == "RULE-1" and exempt_obligation:
                                judgment = "not_applicable"
                            if ref == "RULE-1" and group == "TestMesh" and lower_harness_coverage:
                                judgment = "partial"
                            run_id = str(run) if reuse_run_ids else f"{group}-{run}"
                            writer.writerow((group, run_id, ref, meaning, "claim-1" if cite_output else "", judgment, ""))
            command = [sys.executable, str(SCORER), str(review)]
            if not summary_only:
                command.extend(("--baseline", "Direct", "--harness", "TestMesh"))
                for ref in risk_refs:
                    command.extend(("--risk-ref", ref))
                if use_reference:
                    command.extend(("--reference-csv", str(reference)))
            return subprocess.run(command, capture_output=True, text=True, check=False)

    def test_gate_rejects_omitting_the_same_reference_from_every_run(self):
        result = self.run_gate(include_obligation=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn("missing: RULE-1", result.stderr)

    def test_gate_requires_the_reference_denominator(self):
        result = self.run_gate(use_reference=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn("--reference-csv is required", result.stderr)

    def test_gate_rejects_semantic_drift_even_when_ids_match(self):
        result = self.run_gate(change_meaning=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("changed semantics: RULE-1", result.stderr)

    def test_gate_rejects_reviewers_exempting_an_applicable_reference(self):
        result = self.run_gate(exempt_obligation=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("the frozen reference is applicable: RULE-1", result.stderr)

    def test_gate_accepts_two_complete_cohorts(self):
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stderr)
        gate = json.loads(result.stdout)["gate"]
        self.assertTrue(gate["passed"])
        self.assertEqual(gate["kind"], "relative_comparison")
        self.assertFalse(gate["release_authority"])
        self.assertRegex(gate["reference_sha256"], r"^[0-9a-f]{64}$")
        self.assertEqual(gate["risk_reference_ids"], ["RISK-1", "RISK-2"])

    def test_gate_rejects_a_risk_subset_supplied_by_the_scorer(self):
        result = self.run_gate(risk_refs=["RISK-1"])
        self.assertEqual(result.returncode, 2)
        self.assertIn("risk IDs must match the frozen reference", result.stderr)

    def test_gate_rejects_the_same_execution_in_both_cohorts(self):
        result = self.run_gate(reuse_run_ids=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("execution IDs must be distinct", result.stderr)

    def test_gate_rejects_a_coverage_claim_without_an_output_locator(self):
        result = self.run_gate(cite_output=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn("full and partial coverage require output_id", result.stderr)

    def test_gate_reports_a_comparable_quality_failure(self):
        result = self.run_gate(lower_harness_coverage=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertFalse(json.loads(result.stdout)["gate"]["passed"])

    def test_summary_only_still_accepts_legacy_tables(self):
        result = self.run_gate(cite_output=False, summary_only=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("gate", json.loads(result.stdout))


class FormalAcceptanceTests(unittest.TestCase):
    def run_acceptance(self, *, invalid_requirement=False, false_positives=False, failed_attempt=False,
                       no_approval=False, omit_judgment=False, wrong_hash=False, wrong_attempt_configuration=False,
                       no_finding_reference=False, findings_in_no_finding_reference=(), no_invalid_findings_limit=False,
                       negative_control=None, unknown_failed_tokens=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            reference = root / "reference.csv"
            reference_rows = "reference_id,reference_semantics,reference_type\nREQ-1,Real requirement,obligation\n"
            if not no_finding_reference:
                reference_rows += "ISSUE-1,Real issue,finding\n"
            reference.write_text(reference_rows, encoding="utf-8")
            attempt = {
                "group": "TestMesh", "run_id": "run-1", "status": "succeeded",
                "configuration_sha256": "c" * 64 if wrong_attempt_configuration else "a" * 64,
                "tokens": 100, "elapsed_ms": 300, "requirements": ["R1"],
                "findings": [] if no_finding_reference else ["F1"], "claims": [],
            }
            judgments = [("R1", "valid_requirement")]
            if not no_finding_reference:
                judgments.append(("F1", "valid_issue"))
            for index, label in enumerate(findings_in_no_finding_reference, start=1):
                item = f"F{index}"
                attempt["findings"].append(item)
                judgments.append((item, label))
            if invalid_requirement:
                attempt["requirements"].append("R2")
                judgments.append(("R2", "invalid_requirement"))
            if false_positives:
                attempt["findings"].extend(("F2", "F3", "F4"))
                judgments.extend((item, "invalid_issue") for item in ("F2", "F3", "F4"))
            attempts = [attempt]
            if failed_attempt or unknown_failed_tokens:
                attempts.append({"group": "TestMesh", "run_id": "run-2", "status": "failed", "tokens": None if unknown_failed_tokens else 20,
                                 "configuration_sha256": "a" * 64, "elapsed_ms": 40,
                                 "requirements": [], "findings": [], "claims": []})
            manifest = {
                "experiment_id": "evaluation-1", "configuration_sha256": "a" * 64, "release_group": "TestMesh",
                "reference": {"approval_id": "" if no_approval else "APP-1", "approved_by": "QA", "version": "v1",
                              "sha256": "b" * 64 if wrong_hash else hashlib.sha256(reference.read_bytes()).hexdigest()},
                "attempts": attempts,
                "thresholds": {
                    "min_attempts": 1, "min_requirement_precision": 0.8, "min_requirement_recall": 0.8,
                    "min_finding_precision": 0.8, "min_finding_recall": 0.8, "min_evidence_support": 0.8,
                    "min_success_rate": 0.8, "max_claim_errors": 10, "max_duplicate_findings": 10,
                    "max_tokens_per_attempt": 500, "max_elapsed_ms_per_attempt": 500,
                },
            }
            if no_finding_reference and not no_invalid_findings_limit:
                manifest["thresholds"]["max_invalid_findings"] = 0
            control_args = []
            if negative_control is not None:
                controls = root / "controls.csv"
                controls.write_text("control_id,output_to_check\nNEG-1,Answered issue reported open\n", encoding="utf-8")
                manifest["reference"]["controls_sha256"] = hashlib.sha256(controls.read_bytes()).hexdigest()
                control_review = root / "control-review.csv"
                with control_review.open("w", encoding="utf-8", newline="") as stream:
                    writer = csv.writer(stream)
                    writer.writerow(FIELDS)
                    writer.writerow(("TestMesh", "run-1", "NEG-1", "Answered issue reported open",
                                     "F1" if negative_control == "control_hit" else "", negative_control, ""))
                control_args = ["--control-csv", str(controls), "--control-review-csv", str(control_review)]
            manifest_path = root / "acceptance.json"
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            review = root / "review.csv"
            with review.open("w", encoding="utf-8", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow(FIELDS)
                writer.writerow(("TestMesh", "run-1", "REQ-1", "Real requirement", "R1", "full", ""))
                if not no_finding_reference:
                    writer.writerow(("TestMesh", "run-1", "ISSUE-1", "Real issue", "F1", "full", ""))
                for item, judgment in judgments:
                    writer.writerow(("TestMesh", "run-1", "", "", item, judgment, ""))
                    if not omit_judgment or item != "F1":
                        writer.writerow(("TestMesh", "run-1", "", "", item, "evidence_supported", ""))
            return subprocess.run([sys.executable, str(SCORER), str(review), "--reference-csv", str(reference),
                                   "--acceptance-manifest", str(manifest_path), *control_args], capture_output=True, text=True, check=False)

    def test_negative_control_hit_blocks_a_complete_report(self):
        result = self.run_acceptance(negative_control="control_hit")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("negative_controls", json.loads(result.stdout)["acceptance"]["failed_checks"])

    def test_negative_control_requires_an_independent_judgment(self):
        result = self.run_acceptance(negative_control="")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("negative control judgment", result.stderr)

    def test_negative_control_clear_passes(self):
        result = self.run_acceptance(negative_control="control_clear")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_passes_with_approved_reference_and_full_inventory(self):
        result = self.run_acceptance()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)["acceptance"]["passed"])

    def test_rejects_low_requirement_precision_even_when_recall_is_full(self):
        result = self.run_acceptance(invalid_requirement=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("min_requirement_precision", json.loads(result.stdout)["acceptance"]["failed_checks"])

    def test_rejects_many_false_findings_even_when_all_reference_findings_are_found(self):
        result = self.run_acceptance(false_positives=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("min_finding_precision", json.loads(result.stdout)["acceptance"]["failed_checks"])

    def test_counts_failed_run_missing_from_review_rows(self):
        result = self.run_acceptance(failed_attempt=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        acceptance = json.loads(result.stdout)["acceptance"]
        self.assertEqual(acceptance["metrics"]["success_rate"], 0.5)
        self.assertIn("min_success_rate", acceptance["failed_checks"])

    def test_counts_a_real_failure_with_unknown_tokens_and_blocks_release_on_missing_metering(self):
        result = self.run_acceptance(unknown_failed_tokens=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        acceptance = json.loads(result.stdout)["acceptance"]
        self.assertEqual(acceptance["metrics"]["success_rate"], 0.5)
        self.assertEqual(acceptance["metrics"]["unmetered_run_ids"], ["run-2"])
        self.assertIsNone(acceptance["metrics"]["total_tokens"])
        self.assertIn("metering_incomplete", acceptance["failed_checks"])

    def test_requires_recorded_approval(self):
        result = self.run_acceptance(no_approval=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("approval_id", result.stderr)

    def test_rejects_mismatched_frozen_reference(self):
        result = self.run_acceptance(wrong_hash=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("reference SHA-256 does not match", result.stderr)

    def test_rejects_unsettled_evidence_judgment(self):
        result = self.run_acceptance(omit_judgment=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("missing evidence judgments: F1", result.stderr)

    def test_rejects_attempt_from_different_configuration(self):
        result = self.run_acceptance(wrong_attempt_configuration=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("run-1: configuration SHA-256 does not match", result.stderr)

    def test_no_finding_reference_passes_with_empty_findings(self):
        result = self.run_acceptance(no_finding_reference=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        metrics = json.loads(result.stdout)["acceptance"]["metrics"]
        self.assertIsNone(metrics["finding_precision"])
        self.assertIsNone(metrics["finding_recall"])
        self.assertEqual(metrics["invalid_findings"], 0)

    def test_no_finding_reference_counts_duplicates_and_false_positives(self):
        result = self.run_acceptance(
            no_finding_reference=True, findings_in_no_finding_reference=("invalid_issue", "duplicate_issue"),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        acceptance = json.loads(result.stdout)["acceptance"]
        self.assertEqual(acceptance["metrics"]["invalid_findings"], 2)
        self.assertIn("max_invalid_findings", acceptance["failed_checks"])

    def test_no_finding_reference_requires_false_positive_limit(self):
        result = self.run_acceptance(no_finding_reference=True, no_invalid_findings_limit=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("thresholds.max_invalid_findings", result.stderr)

    def test_no_finding_reference_cannot_relabel_unexpected_finding_valid(self):
        result = self.run_acceptance(no_finding_reference=True, findings_in_no_finding_reference=("valid_issue",))
        self.assertEqual(result.returncode, 2)
        self.assertIn("valid issues contradict the approved no-Finding reference", result.stderr)


if __name__ == "__main__":
    unittest.main()
