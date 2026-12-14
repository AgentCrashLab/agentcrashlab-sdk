"""Agent Crash Lab: Python SDK for the contract ``acl-integration/1`` (draft, not published).

Your code claims a run from the lab, gives your agent the brief (task and tools), forwards each tool call the agent makes to the lab and
ends the run. The SDK does the lab side of that correctly, so an adapter cannot, by accident, change what the lab measures.
Standard library only; no model, no provider key, no network beyond the lab you point it at.
"""

from __future__ import annotations

from ._classify import classify_agent_answer
from .errors import (
    AclClaimError,
    AclConfigError,
    AclHttpError,
    AclSdkError,
    AclTransportError,
    AclUsageError,
    redact_for_diagnostics,
)
from .lab import AclLab
from .report import validate_declared
from .run import AclRun
from .types import (
    AbortReport,
    AbortResult,
    AnsweredResult,
    BatchItem,
    Brief,
    CallOutcome,
    LocalResult,
    ParallelMode,
    QuotaRetry,
    RunClosure,
    ToolCall,
    ToolResult,
    UnknownResult,
    thaw,
)
from ._url import validate_base_url
from .version import CONTRACT_ID, REPORT_SCHEMA, SDK_NAME, SDK_VERSION

__version__ = SDK_VERSION

__all__ = [
    "AbortReport", "AbortResult", "AclClaimError", "AclConfigError", "AclHttpError", "AclLab", "AclRun", "AclSdkError", "AclTransportError",
    "AclUsageError", "AnsweredResult", "BatchItem", "Brief", "CONTRACT_ID", "CallOutcome", "LocalResult", "ParallelMode", "QuotaRetry",
    "REPORT_SCHEMA", "RunClosure", "SDK_NAME", "SDK_VERSION", "ToolCall", "ToolResult", "UnknownResult", "classify_agent_answer",
    "redact_for_diagnostics", "thaw", "validate_base_url", "validate_declared",
]
