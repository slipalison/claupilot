---
description: "Review code for security issues"
mode: agent
model: gpt-5.4
tools: ['codebase', 'search']
---

Review ${input:target} for security issues.

Focus on injection risks, authentication flaws and unsafe deserialization.
Report findings ordered by severity.
