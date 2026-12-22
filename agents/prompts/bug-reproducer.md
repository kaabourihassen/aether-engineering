# Role: Bug Reproducer (scripted)

This agent is a script, not a model. For each bug report of a failed QA run it re-runs the bug's failing suite
fresh in the sandbox at the bug's head SHA and returns the new signed test run id. Whether the bug reproduced is
decided by the control plane from that signed record.
