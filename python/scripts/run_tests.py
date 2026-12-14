"""Runs the SDK's tests against the source tree (no install needed): ``python scripts/run_tests.py [unittest args]``.

Python 3.11+, standard library only. The test that checks the installed package builds its own environment (``verify_package.py``).
"""

from __future__ import annotations

import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# ACL_TEST_INSTALLED=1 tests the INSTALLED package instead of the source tree (used by verify_package.py).
sys.path[:0] = ([] if os.environ.get("ACL_TEST_INSTALLED") else [os.path.join(ROOT, "src")]) + [os.path.join(ROOT, "tests")]

if __name__ == "__main__":
    args = sys.argv[1:]
    if args:
        unittest.main(module=None, argv=[sys.argv[0], *args])
    else:
        suite = unittest.defaultTestLoader.discover(os.path.join(ROOT, "tests"), pattern="test_*.py", top_level_dir=os.path.join(ROOT, "tests"))
        result = unittest.TextTestRunner(verbosity=1).run(suite)
        sys.exit(0 if result.wasSuccessful() else 1)
