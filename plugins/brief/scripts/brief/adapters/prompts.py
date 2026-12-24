"""Fixed main-agent instructions, separate from versioned Brief content."""

BRIEF_READING_GUIDE = (
    "This Brief helps you recall what has happened and what has been observed so far (Claims), "
    "and relate those findings to the task's requirements and constraints. "
    "Claims form a graded index of the session, with labels indicating their recorded support.\n"
    "Use it for progressive inspection: start with the Claim summaries and their requirement/constraint links, "
    "then use inspect_brief to trace specific records when needed. "
    "Inspect the underlying evidence only when you need more detail."
)
