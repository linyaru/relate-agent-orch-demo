import time
import unittest

import humanize


class AgoTest(unittest.TestCase):
    def test_today(self):
        self.assertEqual(humanize.ago(time.time() - 60), "today")

    def test_two_days_ago(self):
        # 44 hours ago is "2 days ago" -- or so we thought.
        self.assertEqual(humanize.ago(time.time() - 44 * 3600), "2 days ago")


if __name__ == "__main__":
    unittest.main()
