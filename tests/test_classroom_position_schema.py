import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]

class ClassroomPositionSchemaTests(unittest.TestCase):
    def test_schema_has_42_seat_limit_and_safe_states(self):
        schema = json.loads((ROOT / "deployment/classroom-position.schema.json").read_text())
        self.assertEqual(schema["properties"]["classId"]["const"], "qieman")
        positions = schema["properties"]["positions"]
        self.assertEqual(positions["maxItems"], 42)
        item = positions["items"]["properties"]
        self.assertEqual(item["seat"]["maximum"], 42)
        self.assertEqual(item["u"]["maximum"], 1)
        self.assertIn("unknown", item["state"]["enum"])
        self.assertIn("lost", item["state"]["enum"])

    def test_mock_publisher_never_contains_tracker_secret(self):
        source = (ROOT / "vision/mock_publisher.py").read_text()
        self.assertIn('os.environ.get("CLASS_TRACKER_KEY"', source)
        self.assertNotIn("CLASS_TRACKER_KEY =", source)

if __name__ == "__main__":
    unittest.main()
