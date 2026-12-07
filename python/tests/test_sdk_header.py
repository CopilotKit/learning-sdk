import os
import re
import sys
import unittest
from pathlib import Path

from learning_sdk import EvidenceSubmitter, TrajectoryGrantIssuer
from test_grant import FakeIntelligence, json_reply


def pyproject_version() -> str:
    # check-packages.sh copies the tests away from the source tree, so it names pyproject.toml.
    path = Path(
        os.environ.get("LEARNING_SDK_PYPROJECT")
        or Path(__file__).resolve().parents[1] / "pyproject.toml"
    )
    match = re.search(r'^version = "([^"]+)"$', path.read_text(), re.MULTILINE)
    assert match, path
    return match.group(1)


class SdkHeaderTest(unittest.TestCase):
    def test_every_request_names_the_sdk_and_its_pyproject_version(self):
        python = "%d.%d.%d" % sys.version_info[:3]
        expected = f"learning-sdk-py/{pyproject_version()} (python/{python})"
        server = FakeIntelligence(json_reply(400, {"code": "NOPE"}))
        self.addCleanup(server.close)
        submitter = EvidenceSubmitter(
            app_api_url=server.url, organization_id="org", project_id="42", api_key="k"
        )
        with self.assertRaises(Exception):
            submitter.submit(
                source_id="s",
                batch_id="b",
                trajectory_id="t",
                app_user_id="u",
                format="ag-ui",
                content="[]",
            )
        issuer = TrajectoryGrantIssuer(
            app_api_url=server.url, gateway_url="wss://gw.example/client", api_key="k"
        )
        with self.assertRaises(Exception):
            issuer.issue(trajectory_id="92f19764-39bd-490a-81b9-93ef810a7012", app_user_id="u")
        self.assertEqual(
            [
                {name.lower(): value for name, value in request["headers"].items()}.get(
                    "x-learning-sdk"
                )
                for request in server.requests
            ],
            [expected, expected],
        )
        self.assertTrue(expected.isascii() and len(expected) <= 128)


if __name__ == "__main__":
    unittest.main()
