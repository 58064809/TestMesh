"""Freeze or verify the RA04 phase-one source, reference and historical result bundle offline."""

import argparse
import hashlib
import io
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
DATASETS = Path("evaluation/datasets/requirement_analysis")
RESULTS = Path("evaluation/results")
FIRST = RESULTS / "requirement-model-comparison-34ab9070-baa3-4b37-bc5e-491f8bd1f2d9"
SECOND = RESULTS / "requirement-model-comparison-3ffc038e-9ce3-41a1-b916-ea741803d11d"
SHOPPING = RESULTS / "smart-shopping-requirement-analysis-agent-quality-v4.json"
RECORD = ROOT / "evaluation/ra04-phase01-freeze.json"
CURRENT_RECORD = ROOT / "evaluation/ra04-v12-freeze-20261207.json"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def load(path):
    return json.loads((ROOT / path).read_bytes())


def inputs():
    paths = {Path(name) for name in (
        "package.json", "package-lock.json", "tsconfig.server.json",
        "evaluation/bus-requirement-review-reference.md", "evaluation/ra04-minimum-reference.md",
        "evaluation/datasets/evaluator_benchmark/smart_shopping_v1.1/evidence-constraint-regression.json",
        "scripts/run-requirement-model-comparison.ts", "scripts/run-requirement-evidence-regression.ts",
        "scripts/score-requirement-adjudication.py", "scripts/freeze-ra04-baseline.py",
    )}
    paths.add(SHOPPING)
    for directory in (DATASETS / "bus_demo_v1", DATASETS / "display_label_v1",
                      DATASETS / "smart_shopping_v1.1", FIRST, SECOND):
        paths.update(p.relative_to(ROOT) for p in (ROOT / directory).iterdir() if p.is_file())
    for directory in ("server", "src"):
        paths.update(p.relative_to(ROOT) for p in (ROOT / directory).rglob("*")
                     if p.is_file() and p.suffix in {".ts", ".tsx", ".json", ".md", ".yaml", ".yml"})
    return sorted(p.as_posix() for p in paths)


def historical_runs():
    rows = []
    for folder in (FIRST, SECOND):
        manifest = load(folder / "manifest.json")
        for name in ("PRD.md", "policy.md"):
            material = ROOT / DATASETS / "bus_demo_v1" / name
            matched = [sha for path, sha in manifest["inputs"].items()
                       if path.replace(chr(92), "/").split("/")[-1] == name]
            if matched != [digest(material.read_bytes())]:
                raise ValueError(f"{folder}: archived input differs from {name}")
        success = [r for r in load(folder / "summary.json")["results"] if r is not None]
        failed = [load(p) for p in sorted((ROOT / folder).glob("*.error.json"))]
        for row in success + failed:
            rows.append({"experiment": folder.name, "run": row["id"], "model": row["model"],
                         "traceId": row["ref"]["traceId"], "status": "failed" if "error" in row else "succeeded",
                         "elapsedMs": row.get("elapsedMs"), "calls": row.get("calls"),
                         "tokens": row.get("usage"), "costCurrencyAmount": None, "error": row.get("error")})
    return rows


def snapshot(current=False):
    buffer = io.BytesIO()
    names = set(inputs())
    if current:
        names.update((
            "data/ra04-v12-20261207/run.mjs",
            "data/ra04-v12-20261207/export-evidence.py",
            "tests/requirement-quality-audit.test.ts",
            "tests/requirement-analysis-agent.test.ts",
            "tests/requirement-computation-postgres.test.ts",
            "tests/test_score_requirement_adjudication.py",
        ))
    names = sorted(names)
    inventory = {}
    with ZipFile(buffer, "w") as archive:
        for name in names:
            data = (ROOT / name).read_bytes()
            entry = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED)
            inventory[name] = digest(data)
    quality = load(SHOPPING)
    metrics = quality["semantic"]["metrics"]
    record = {
        "version": "RA04-v12-2026-12-07" if current else "RA04-phase01-2026-12-06",
        "sourceScope": "TypeScript server, client source, skills, package lock and selected evaluation artifacts",
        "archiveSha256": digest(buffer.getvalue()),
        "fileCount": len(names),
        "files": inventory,
        "referenceStatus": "pending_independent_human_review",
        "historicalBusAttempts": historical_runs(),
        "historicalShopping": {
            "source": SHOPPING.as_posix(), "model": quality["agent"]["model"],
            "promptVersion": quality["agent"]["promptVersion"], "evidenceClass": quality["evidenceClass"],
            "semanticJudgeCounts": {k: metrics[k] for k in ("goldCount", "covered", "partial", "missing", "contradicted")},
        },
    }
    return buffer.getvalue(), record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--freeze", type=Path, metavar="NEW_ZIP")
    action.add_argument("--check", type=Path, metavar="FROZEN_ZIP")
    parser.add_argument("--current", action="store_true", help="use the RA04 v12 run manifest")
    args = parser.parse_args()
    record_path = CURRENT_RECORD if args.current else RECORD
    if args.check:
        record = load(record_path)
        data = args.check.read_bytes()
        if digest(data) != record["archiveSha256"]:
            raise ValueError("Archive digest differs from frozen manifest")
        with ZipFile(io.BytesIO(data)) as archive:
            if sorted(archive.namelist()) != sorted(record["files"]):
                raise ValueError("Archive inventory differs from frozen manifest")
            for name, expected in record["files"].items():
                if digest(archive.read(name)) != expected:
                    raise ValueError(f"File digest differs: {name}")
        print(f"Verified {len(record['files'])} frozen files")
        return
    data, record = snapshot(args.current)
    if record_path.exists() or args.freeze.exists():
        raise FileExistsError("Freeze destination already exists")
    args.freeze.parent.mkdir(parents=True, exist_ok=True)
    with args.freeze.open("xb") as archive:
        archive.write(data)
    with record_path.open("x", encoding="utf-8") as manifest:
        json.dump(record, manifest, ensure_ascii=False, indent=2)
        manifest.write("\n")
    print(f"Frozen {record['fileCount']} files; SHA-256 {record['archiveSha256']}")


if __name__ == "__main__":
    main()
