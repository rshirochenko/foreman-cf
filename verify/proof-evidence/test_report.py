import unittest

from report import render

SHA = "1234567890abcdef" * 2 + "12345678"


def check(name, check_id, status="completed", conclusion="success", **fields):
    return dict(name=name, id=check_id, status=status, conclusion=conclusion,
                head_sha=SHA, app={"slug": "github-actions"}, **fields)


class EvidenceTests(unittest.TestCase):
    def test_mixed_states_and_pages_keep_only_literal_results(self):
        rendered = render(
            SHA, "22",
            [{"check_runs": [check("native", 9), check("wasm", 10, "in_progress", None)]},
             {"check_runs": [check("formal", 11, conclusion="failure"),
                             check("mutation", 12, conclusion="skipped")]}],
            [[{"context": "external", "state": "pending", "id": 13}]],
        )
        for text in (SHA, "run ID: `22`", "native | completed | conclusion: success",
                     "wasm | in_progress | conclusion: —", "formal | completed | conclusion: failure",
                     "mutation | completed | conclusion: skipped", "external | pending",
                     "does not determine required checks"):
            self.assertIn(text, rendered)

    def test_recursive_reporter_entry_is_not_evidence(self):
        rendered = render(SHA, "", [{"check_runs": [check("Read-only evidence snapshot", 7)]}], [])
        self.assertNotIn("check ID: 7", rendered)

    def test_escapes_labels_and_ignores_urls_and_details(self):
        record = check("</pre><script>bad()</script>", 3,
                       details_url="https://bad.example", output={"text": "hidden"})
        rendered = render(SHA, "", [{"check_runs": [record]}], [])
        self.assertIn("&lt;/pre&gt;&lt;script&gt;bad()&lt;/script&gt;", rendered)
        for dangerous in ("<script>", "bad.example", "hidden"):
            self.assertNotIn(dangerous, rendered)

    def test_distinguishes_missing_records_from_unavailable_api(self):
        report = render(SHA, "", [], None)
        self.assertIn("GitHub returned no records for this commit.", report)
        self.assertIn("Unavailable: GitHub API request failed.", report)
        self.assertNotIn("all checks passed", report.lower())

    def test_wrong_target_and_malformed_records_fail_closed(self):
        record = check("not from this commit", 5)
        record["head_sha"] = "f" * 40
        with self.assertRaisesRegex(ValueError, "does not match"):
            render(SHA, "", [{"check_runs": [record]}], [])
        with self.assertRaisesRegex(ValueError, "SHA"):
            render("main", "", [], [])
        with self.assertRaisesRegex(ValueError, "run ID"):
            render(SHA, "1;2", [], [])
        with self.assertRaises(KeyError):
            render(SHA, "", [{"unexpected": []}], [])


if __name__ == "__main__":
    unittest.main()
