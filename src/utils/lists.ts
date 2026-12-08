/**
 * Modifications copyright 2025 bahulneel/ec2-action-builder contributors.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from unblocked/ec2-action-builder (Apache-2.0).
 */

/** Parse a comma-separated input into trimmed, non-empty tokens. */
export function parseCommaSeparatedList(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}