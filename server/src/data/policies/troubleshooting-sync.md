---
title: Sync Troubleshooting
type: troubleshooting
---

## Files stuck on Syncing

Check that you are online, then pause and resume sync from the app menu. If files stay pending, sign out and back in. File names longer than 255 characters or containing \ / : * ? " < > | are skipped, as are files larger than 5 GB. Rename or split them and sync again.

## Conflicted copies

If the same file is edited on two devices before they sync, Acme Cloud keeps both: the newer edit keeps the original name and the other becomes "filename (conflict copy - device - date)". Open both, copy the changes you want into one file, and delete the other.

## Storage quota reached

Sync pauses when your workspace reaches its storage limit: 50 GB on Basic, 1 TB on Pro and 5 TB on Enterprise. Delete files you don't need and empty the trash, which also counts toward your quota, or upgrade your plan under Settings > Billing.

## Fixing a workspace that stopped syncing

Use this checklist when sync stays paused or stuck for more than a few minutes and the quick fixes above didn't help. Each step takes a minute or two, and you can stop as soon as sync resumes.

1. Open the sync menu in the desktop app and read the status line. It says whether sync is paused, waiting for a connection, out of storage or blocked on a specific file.
2. Check your storage under Settings > Storage. When the workspace is at its limit, sync pauses until you free up space or upgrade your plan.
3. Make sure you are signed in to the right workspace. People with several workspaces often find that the app is signed in to the wrong one.
4. Look at the list of skipped files in the sync menu. Files with names longer than 255 characters, names containing characters such as \ / : * ? " < > |, or sizes over 5 GB are skipped, and one blocked file never stops the others.
5. Pause sync, wait 10 seconds and resume. This restarts the connection without losing anything.
6. Restart the app, then your computer. Update to the latest version at the same time, because older versions can't read newer file formats.
7. Sign out, then sign back in. Your files stay on disk and are re-checked against the cloud, which can take a while on workspaces with more than 100,000 files.
8. As a last resort choose Settings > Advanced > Reset sync. This rebuilds the local index. Your files are not deleted, but the first sync afterwards can take hours on a large workspace.
