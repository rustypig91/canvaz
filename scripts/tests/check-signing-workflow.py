"""Check the release workflow's credential boundaries without signing anything."""

import os
from pathlib import Path
import re
import subprocess
import tempfile

import yaml


workflows = Path(__file__).resolve().parents[2] / ".github/workflows"
for name in ("build", "store", "privacy-policy", "release"):
    workflow = yaml.safe_load((workflows / f"{name}.yml").read_text())
    for job in workflow["jobs"].values():
        for item in [job, *job.get("steps", [])]:
            action = item.get("uses", "")
            if action and not action.startswith("./"):
                assert re.fullmatch(r"[^@]+@[a-f0-9]{40}", action), action
            if action.startswith("swatinem/rust-cache@"):
                assert item["if"] == "inputs.release_version == ''"
            if action.startswith("actions/setup-node@"):
                assert item["with"]["package-manager-cache"] is False
                if "cache" in item["with"]:
                    assert "inputs.release_version == ''" in item["with"]["cache"]

release = yaml.safe_load((workflows / "release.yml").read_text())
job = release["jobs"]["sign-windows"]
assert job["environment"] == "windows-signing"
steps = job["steps"]
login = next(step for step in steps if step.get("id") == "login")
assert "CertumLogin.java" in login["run"]
for secret in ("CERTUM_EMAIL", "CERTUM_TOTP_SECRET"):
    assert login["env"][secret] == "${{ secrets." + secret + " }}"
    assert str(release).count("secrets." + secret) == 1

bundle = next(step for step in steps if "tauri.js bundle" in step.get("run", ""))
cleanup = steps[steps.index(bundle) + 1]
assert cleanup["if"] == "always()"
assert steps.index(login) < steps.index(bundle) < steps.index(cleanup)
assert all("upload-artifact" not in step.get("uses", "") for step in steps[:steps.index(cleanup)])

# Exercise the exact cleanup command after a complete or partial login, and
# when an earlier failure prevented creation of the temporary directory.
with tempfile.TemporaryDirectory(prefix="signing tests ") as temp:
    cache = Path(temp) / "canvaz-jsign"
    keep = Path(temp) / "unrelated"
    keep.touch()
    for state in ("complete", "partial", "absent"):
        if state != "absent":
            cache.mkdir()
        if state == "complete":
            (cache / "certumcloud").mkdir()
            (cache / "certumcloud/session.json").write_text("fixture")
        subprocess.run(
            ["pwsh", "-NoProfile", "-NonInteractive", "-Command", cleanup["run"]],
            env={**os.environ, "RUNNER_TEMP": temp},
            check=True,
        )
        assert not cache.exists() and keep.exists()
