import 'dotenv/config';
import { hasMergedPR } from './team_issues_report.js';
import { createLinearClient } from './linear_client.js';

const linearClient = createLinearClient();

/**
 * Normalize line terminators to standard \n
 * Replaces Unicode line separators (U+2028) and paragraph separators (U+2029)
 * with standard newline characters
 */
function normalizeLineTerminators(text) {
  if (!text) return text;
  return text
    .replace(/\u2028/g, '\n')  // Line Separator
    .replace(/\u2029/g, '\n')   // Paragraph Separator
    .replace(/\r\n/g, '\n')     // Windows line endings
    .replace(/\r/g, '\n');      // Old Mac line endings
}

/**
 * Apply optional since/until bounds to a Linear filter field (e.g. createdAt, updatedAt)
 */
function applyDateBounds(filter, field, since, until) {
  if (!since && !until) return;
  filter[field] = {
    ...(since && { gte: since }),
    ...(until && { lte: until }),
  };
}

/**
 * Date range for the last N fully completed calendar months (excludes the current month).
 * Example: on 17 Jul 2026 with N=6 → 1 Jan 2026 … 30 Jun 2026.
 */
function getLastCompletedMonthsRange(months) {
  const now = new Date();
  const since = new Date(now.getFullYear(), now.getMonth() - months, 1);
  const until = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  const startLabel = `${monthNames[since.getMonth()]} ${since.getFullYear()}`;
  const endLabel = `${monthNames[until.getMonth()]} ${until.getFullYear()}`;
  const rangeLabel = startLabel === endLabel
    ? startLabel
    : `${startLabel} – ${endLabel}`;
  return { since, until, rangeLabel, months };
}

/**
 * Date range for a calendar year.
 * For the current year, bounds `until` to `now` (year-to-date).
 */
function getYearRange(year, now = new Date()) {
  const currentYear = now.getFullYear();
  if (!Number.isInteger(year) || year < 1970 || year > 9999) {
    throw new Error(`Invalid year: ${year}. Use a 4-digit year (e.g. 2026).`);
  }
  if (year > currentYear) {
    throw new Error(`Year ${year} is in the future (current year is ${currentYear}).`);
  }
  const since = new Date(year, 0, 1, 0, 0, 0, 0);
  const isCurrentYear = year === currentYear;
  const until = isCurrentYear
    ? now
    : new Date(year, 11, 31, 23, 59, 59, 999);
  const rangeLabel = isCurrentYear
    ? `Year ${year} (YTD: ${since.toLocaleDateString()} – ${until.toLocaleDateString()})`
    : `Year ${year} (${since.toLocaleDateString()} – ${until.toLocaleDateString()})`;
  return { since, until, rangeLabel, year, isCurrentYear };
}

/**
 * Parse a YYYY-MM-DD string as local start-of-day or end-of-day Date.
 */
function parseIsoDateBoundary(dateStr, endOfDay = false) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new Error(`Invalid date "${dateStr}". Expected YYYY-MM-DD (e.g. 2026-01-01).`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = endOfDay
    ? new Date(year, month - 1, day, 23, 59, 59, 999)
    : new Date(year, month - 1, day, 0, 0, 0, 0);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${dateStr}".`);
  }
  return date;
}

/**
 * Fetch all pages from a paginated Linear connection query.
 */
async function fetchAllPages(fetchPage) {
  const nodes = [];
  let hasNextPage = true;
  let after = null;

  while (hasNextPage) {
    const page = await fetchPage(after);
    const pageNodes = page?.nodes || [];
    nodes.push(...pageNodes);
    hasNextPage = Boolean(page?.pageInfo?.hasNextPage);
    after = page?.pageInfo?.endCursor ?? null;
    if (pageNodes.length === 0 || !after) break;
  }

  return nodes;
}

/**
 * Get user activity including comments, reactions, and issue interactions
 * @param {string} userEmail - Email of the user to track
 * @param {Object} options - Optional filters
 * @param {Date} options.since - Only get activity since this date
 * @param {Date} options.until - Only get activity until this date
 * @param {number} options.limit - Maximum number of results per query
 * @param {boolean} options.includeArchived - Linear `includeArchived` on issues and comments queries (default false)
 */
async function getUserActivity(userEmail, options = {}) {
  const { since, until, limit = 100, includeArchived = false } = options;
  
  try {
    // First, find the user by email (with pagination to get all users)
    const userSpinner = createSpinner('Searching for user');
    userSpinner.start();
    const allUsers = await fetchAllPages((after) =>
      linearClient.users({
        first: 50,
        ...(after && { after }),
      })
    );
    
    userSpinner.stop();
    console.log(`   Found ${allUsers.length} users in workspace`);
    
    // Try to find user by email (case-insensitive)
    let user = allUsers.find(u => 
      u.email && u.email.toLowerCase() === userEmail.toLowerCase()
    );
    
    // If not found by exact email, try partial match
    if (!user) {
      user = allUsers.find(u => 
        u.email && u.email.toLowerCase().includes(userEmail.toLowerCase())
      );
    }
    
    // Debug: show first few users if not found
    if (!user) {
      console.log('\n   Available users (first 10):');
      allUsers.slice(0, 10).forEach(u => {
        console.log(`   - ${u.name} (${u.email || 'no email'})`);
      });
      throw new Error(`User with email ${userEmail} not found. Found ${allUsers.length} users total.`);
    }
    
    console.log(`\n📊 Fetching activity for: ${user.name} (${user.email})\n`);
    
    const activity = {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
      comments: [],
      reactions: [],
      issueUpdates: [],
      issueCreations: [],
      issueAssignments: [],
      withMergedPRs: 0,
    };
    
    // Get all comments by this user
    const commentsSpinner = createSpinner('Fetching comments');
    commentsSpinner.start();
    const commentsFilter = {
      user: { id: { eq: user.id } },
    };
    applyDateBounds(commentsFilter, 'createdAt', since, until);
    
    const commentNodes = await fetchAllPages((after) =>
      linearClient.comments({
        filter: commentsFilter,
        first: limit,
        ...(after && { after }),
        ...(includeArchived && { includeArchived: true }),
      })
    );
    
    for (const comment of commentNodes) {
      const issue = await comment.issue;
      activity.comments.push({
        id: comment.id,
        body: normalizeLineTerminators(comment.body || ''),
        createdAt: comment.createdAt,
        issue: {
          id: issue?.id,
          title: issue?.title,
          identifier: issue?.identifier,
          url: issue?.url,
        },
      });
    }
    commentsSpinner.stop();
    console.log(`   Found ${commentNodes.length} comment(s)`);
    
    // Get reactions by this user
    const reactionsSpinner = createSpinner('Fetching reactions');
    reactionsSpinner.start();
    let reactionNodes = [];
    let reactionsByIssue = new Map();
    
    try {
      const reactionsFilter = {
        user: { id: { eq: user.id } },
      };
      applyDateBounds(reactionsFilter, 'createdAt', since, until);
      reactionNodes = await fetchAllPages((after) =>
        linearClient.reactions({
          filter: reactionsFilter,
          first: limit,
          ...(after && { after }),
        })
      );
      
      // Group reactions by issue
      for (const reaction of reactionNodes) {
        const issue = await reaction.issue;
        if (issue) {
          if (!reactionsByIssue.has(issue.id)) {
            reactionsByIssue.set(issue.id, []);
          }
          reactionsByIssue.get(issue.id).push({
            emoji: reaction.emoji,
            createdAt: reaction.createdAt,
          });
          
          // Also add to reactions array
          activity.reactions.push({
            id: reaction.id,
            emoji: reaction.emoji,
            createdAt: reaction.createdAt,
            issue: {
              id: issue.id,
              title: issue.title,
              identifier: issue.identifier,
              url: issue.url,
            },
          });
        }
      }
      reactionsSpinner.stop();
    } catch (err) {
      reactionsSpinner.stop();
      console.warn('   Warning: Could not fetch reactions:', err.message);
      console.warn('   Reactions feature may not be available in your Linear workspace');
    }
    
    // Get issues where user has interacted (commented or reacted)
    const interactionsSpinner = createSpinner('Fetching issue interactions');
    interactionsSpinner.start();
    const issueIdsWithActivity = new Set();
    
    // Add issue IDs from comments
    activity.comments.forEach(comment => {
      if (comment.issue?.id) {
        issueIdsWithActivity.add(comment.issue.id);
      }
    });
    
    // Add issue IDs from reactions
    reactionsByIssue.forEach((_, issueId) => {
      issueIdsWithActivity.add(issueId);
    });
    
    // Fetch issue details for issues with activity
    for (const issueId of issueIdsWithActivity) {
      try {
        const issue = await linearClient.issue(issueId);
        if (issue) {
          const issueComments = activity.comments.filter(c => c.issue?.id === issueId);
          const issueReactions = reactionsByIssue.get(issueId) || [];
          
          activity.issueUpdates.push({
            issue: {
              id: issue.id,
              title: issue.title,
              identifier: issue.identifier,
              url: issue.url,
              state: (await issue.state)?.name,
            },
            comments: issueComments.map(c => ({
              id: c.id,
              body: c.body,
              createdAt: c.createdAt,
            })),
            reactions: issueReactions,
            lastUpdated: issue.updatedAt,
          });
        }
      } catch (err) {
        console.warn(`   Warning: Could not fetch issue ${issueId}:`, err.message);
      }
    }
    interactionsSpinner.stop();
    console.log(`   Found ${activity.issueUpdates.length} issue interaction(s)`);
    
    // Get issues assigned to user
    const assignedSpinner = createSpinner('Fetching issues assigned to user');
    assignedSpinner.start();
    const assignedFilter = {
      assignee: { id: { eq: user.id } },
    };
    applyDateBounds(assignedFilter, 'updatedAt', since, until);
    
    const assignedIssueNodes = await fetchAllPages((after) =>
      linearClient.issues({
        filter: assignedFilter,
        first: limit,
        ...(after && { after }),
        ...(includeArchived && { includeArchived: true }),
      })
    );
    
    for (const issue of assignedIssueNodes) {
      const state = await issue.state;
      activity.issueAssignments.push({
        id: issue.id,
        title: issue.title,
        identifier: issue.identifier,
        url: issue.url,
        state: state?.name,
        updatedAt: issue.updatedAt,
        description: normalizeLineTerminators(issue.description || ''),
      });
    }
    assignedSpinner.stop();
    console.log(`   Found ${assignedIssueNodes.length} assigned issue(s)`);
    
    // Get issues created by user
    const createdSpinner = createSpinner('Fetching issues created by user');
    createdSpinner.start();
    const createdFilter = {
      creator: { id: { eq: user.id } },
    };
    applyDateBounds(createdFilter, 'updatedAt', since, until);
    
    const createdIssueNodes = await fetchAllPages((after) =>
      linearClient.issues({
        filter: createdFilter,
        first: limit,
        ...(after && { after }),
        ...(includeArchived && { includeArchived: true }),
      })
    );
    
    for (const issue of createdIssueNodes) {
      activity.issueCreations.push({
        id: issue.id,
        title: issue.title,
        identifier: issue.identifier,
        url: issue.url,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        description: normalizeLineTerminators(issue.description || ''),
      });
    }
    createdSpinner.stop();
    console.log(`   Found ${createdIssueNodes.length} created issue(s)`);
    
    const mergedSpinner = createSpinner('Checking issues for merged PRs');
    mergedSpinner.start();
    let mergedPRCount = 0;
    for (const issue of assignedIssueNodes) {
      if (await hasMergedPR(issue)) {
        mergedPRCount++;
      }
    }
    const assignedIssueIds = new Set(assignedIssueNodes.map((i) => i.id));
    for (const issue of createdIssueNodes) {
      if (!assignedIssueIds.has(issue.id) && (await hasMergedPR(issue))) {
        mergedPRCount++;
      }
    }
    mergedSpinner.stop();
    console.log(`   Found ${mergedPRCount} issue(s) with merged PR(s) (assigned + created, deduplicated)`);
    activity.withMergedPRs = mergedPRCount;
    
    return activity;
  } catch (error) {
    console.error('Error fetching user activity:', error);
    throw error;
  }
}

/**
 * Display summary of user activity (minimal console output)
 */
function displaySummary(activity, dateRangeLabel = null) {
  console.log('\n' + '='.repeat(80));
  console.log(`📊 ACTIVITY SUMMARY FOR ${activity.user.name.toUpperCase()}`);
  console.log('='.repeat(80));
  if (dateRangeLabel) {
    console.log(`\n   Date Range: ${dateRangeLabel}`);
  }
  console.log(`\n   Total Comments: ${activity.comments.length}`);
  console.log(`   Issue Interactions: ${activity.issueUpdates.length}`);
  console.log(`   Issues Created: ${activity.issueCreations.length}`);
  console.log(`   Issues Assigned: ${activity.issueAssignments.length}`);
  console.log(`   Issues with merged PRs: ${activity.withMergedPRs}`);
  console.log('='.repeat(80) + '\n');
}

/**
 * Show loading spinner with timer
 */
function createSpinner(message) {
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let frameIndex = 0;
  let startTime = Date.now();
  let intervalId = null;
  
  const update = () => {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const frame = frames[frameIndex % frames.length];
    process.stdout.write(`\r${frame} ${message} (${elapsed}s)`);
    frameIndex++;
  };
  
  return {
    start: () => {
      startTime = Date.now();
      intervalId = setInterval(update, 100);
    },
    stop: () => {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      process.stdout.write(`\r✅ ${message} completed in ${elapsed}s\n`);
    }
  };
}

/**
 * Format and display user activity in a readable way (for file export)
 * This function is kept for backward compatibility but doesn't output to console
 */
function displayActivity(activity) {
  // This function is now only used internally for generating text reports
  // Console output is handled by displaySummary()
  return generateTextReport(activity);
}

/**
 * Generate formatted text report
 */
function generateTextReport(activity, dateRangeLabel = null) {
  let report = '\n' + '='.repeat(80) + '\n';
  report += `📈 ACTIVITY REPORT FOR ${activity.user.name.toUpperCase()}\n`;
  if (dateRangeLabel) {
    report += `📅 Date Range: ${dateRangeLabel}\n`;
  }
  report += '='.repeat(80) + '\n';
  
  report += `\n📝 COMMENTS (${activity.comments.length}):\n`;
  if (activity.comments.length === 0) {
    report += '   No comments found\n';
  } else {
    activity.comments.forEach((comment, idx) => {
      report += `\n   ${idx + 1}. Issue: ${comment.issue.identifier} - ${comment.issue.title}\n`;
      report += `      Date: ${new Date(comment.createdAt).toLocaleString()}\n`;
      report += `      URL: ${comment.issue.url}\n`;
      report += `      Comment:\n`;
      // Indent the comment body for better readability
      const normalizedBody = normalizeLineTerminators(comment.body);
      const commentLines = normalizedBody.split('\n');
      commentLines.forEach(line => {
        report += `         ${line}\n`;
      });
    });
  }
  
  report += `\n💬 ISSUE INTERACTIONS (${activity.issueUpdates.length}):\n`;
  if (activity.issueUpdates.length === 0) {
    report += '   No issue interactions found\n';
  } else {
    activity.issueUpdates.forEach((interaction, idx) => {
      report += `\n   ${idx + 1}. Issue: ${interaction.issue.identifier} - ${interaction.issue.title}\n`;
      report += `      State: ${interaction.issue.state}\n`;
      report += `      Comments: ${interaction.comments.length}\n`;
      report += `      Reactions: ${interaction.reactions.length}\n`;
      if (interaction.reactions.length > 0) {
        report += `      Reaction emojis: ${interaction.reactions.map(r => r.emoji).join(', ')}\n`;
      }
      report += `      Last Updated: ${new Date(interaction.lastUpdated).toLocaleString()}\n`;
      report += `      URL: ${interaction.issue.url}\n`;
    });
  }
  
  report += `\n✨ ISSUES CREATED (${activity.issueCreations.length}):\n`;
  if (activity.issueCreations.length === 0) {
    report += '   No issues created\n';
  } else {
    activity.issueCreations.forEach((issue, idx) => {
      report += `\n   ${idx + 1}. ${issue.identifier} - ${issue.title}\n`;
      report += `      Created: ${new Date(issue.createdAt).toLocaleString()}\n`;
      if (issue.description) {
        report += `      Description:\n`;
        const normalizedDesc = normalizeLineTerminators(issue.description);
        const descLines = normalizedDesc.split('\n');
        descLines.forEach(line => {
          report += `         ${line}\n`;
        });
      }
    });
  }
  
  report += `\n📋 ISSUES ASSIGNED (${activity.issueAssignments.length}):\n`;
  if (activity.issueAssignments.length === 0) {
    report += '   No issues assigned\n';
  } else {
    activity.issueAssignments.forEach((issue, idx) => {
      report += `\n   ${idx + 1}. ${issue.identifier} - ${issue.title} [${issue.state}]\n`;
      if (issue.updatedAt) {
        report += `      Updated: ${new Date(issue.updatedAt).toLocaleString()}\n`;
      }
      if (issue.description) {
        report += `      Description:\n`;
        const normalizedDesc = normalizeLineTerminators(issue.description);
        const descLines = normalizedDesc.split('\n');
        descLines.forEach(line => {
          report += `         ${line}\n`;
        });
      }
    });
  }
  
  report += '\n' + '='.repeat(80) + '\n';
  report += '\n📊 SUMMARY:\n';
  report += `   Total Comments: ${activity.comments.length}\n`;
  report += `   Issue Interactions: ${activity.issueUpdates.length}\n`;
  report += `   Issues Created: ${activity.issueCreations.length}\n`;
  report += `   Issues Assigned: ${activity.issueAssignments.length}\n`;
  report += `   Issues with merged PRs: ${activity.withMergedPRs}\n`;
  report += '='.repeat(80) + '\n';
  
  return report;
}

/**
 * Export activity to text file
 */
async function exportActivityToText(activity, filename = null, dateRangeLabel = null) {
  const fs = await import('fs/promises');
  const path = await import('path');
  
  // Create reports directory if it doesn't exist
  const reportsDir = 'reports';
  try {
    await fs.mkdir(reportsDir, { recursive: true });
  } catch (err) {
    // Directory might already exist, that's fine
  }
  
  if (!filename) {
    // Generate filename based on user and date
    const userSlug = activity.user.email.split('@')[0].replace(/[^a-z0-9]/gi, '_');
    const dateStr = new Date().toISOString().split('T')[0];
    filename = `activity_report_${userSlug}_${dateStr}.txt`;
  }
  
  // Ensure filename is in the reports directory
  const filepath = path.join(reportsDir, filename);
  
  const report = generateTextReport(activity, dateRangeLabel);
  await fs.writeFile(filepath, report, 'utf8');
  return filepath;
}

/**
 * Export activity to JSON file
 */
async function exportActivityToJSON(activity, filename = null) {
  const fs = await import('fs/promises');
  const path = await import('path');
  
  // Create reports directory if it doesn't exist
  const reportsDir = 'reports';
  try {
    await fs.mkdir(reportsDir, { recursive: true });
  } catch (err) {
    // Directory might already exist, that's fine
  }
  
  if (!filename) {
    // Generate filename based on user and date
    const userSlug = activity.user.email.split('@')[0].replace(/[^a-z0-9]/gi, '_');
    const dateStr = new Date().toISOString().split('T')[0];
    filename = `activity_report_${userSlug}_${dateStr}.json`;
  }
  
  // Ensure filename is in the reports directory
  const filepath = path.join(reportsDir, filename);
  
  await fs.writeFile(filepath, JSON.stringify(activity, null, 2), 'utf8');
  return filepath;
}

/**
 * Resolve date bounds, display label, and filename slug from CLI date options.
 */
function resolveDateRange({ lastMonths = null, year = null, fromStr = null, toStr = null, daysBack = 30, now = new Date() }) {
  const activeModes = [
    lastMonths !== null,
    year !== null,
    fromStr !== null || toStr !== null,
  ].filter(Boolean).length;

  if (activeModes > 1) {
    throw new Error('Cannot combine --last-months, --year, and --from/--to. Pick one date range mode.');
  }

  if (lastMonths !== null) {
    const range = getLastCompletedMonthsRange(lastMonths);
    return {
      since: range.since,
      until: range.until,
      dateRangeLabel: `Last ${lastMonths} completed month(s): ${range.rangeLabel}`,
      rangeSlug: `last_${lastMonths}_months`,
      logLines: [
        `📅 Last ${lastMonths} completed month(s): ${range.rangeLabel}`,
        `   (${range.since.toLocaleDateString()} → ${range.until.toLocaleDateString()})\n`,
      ],
    };
  }

  if (year !== null) {
    const range = getYearRange(year, now);
    return {
      since: range.since,
      until: range.until,
      dateRangeLabel: range.rangeLabel,
      rangeSlug: `${year}`,
      logLines: [
        `📅 ${range.rangeLabel}`,
        `   (${range.since.toLocaleDateString()} → ${range.until.toLocaleDateString()})\n`,
      ],
    };
  }

  if (fromStr !== null || toStr !== null) {
    const since = fromStr ? parseIsoDateBoundary(fromStr, false) : null;
    const until = toStr ? parseIsoDateBoundary(toStr, true) : null;
    if (since && until && since > until) {
      throw new Error(`Invalid date range: --from (${fromStr}) is after --to (${toStr}).`);
    }

    let dateRangeLabel;
    let rangeSlug;
    if (since && until) {
      dateRangeLabel = `${since.toLocaleDateString()} – ${until.toLocaleDateString()}`;
      rangeSlug = `${fromStr}_to_${toStr}`;
    } else if (since) {
      dateRangeLabel = `From ${since.toLocaleDateString()} to today`;
      rangeSlug = `from_${fromStr}`;
    } else {
      dateRangeLabel = `Through ${until.toLocaleDateString()}`;
      rangeSlug = `to_${toStr}`;
    }

    return {
      since,
      until,
      dateRangeLabel,
      rangeSlug,
      logLines: [`📅 Date Range: ${dateRangeLabel}\n`],
    };
  }

  if (daysBack === null) {
    return {
      since: null,
      until: null,
      dateRangeLabel: 'All time',
      rangeSlug: null,
      logLines: ['📅 Fetching ALL activity (no date filter)\n'],
    };
  }

  const since = new Date(now);
  since.setDate(since.getDate() - daysBack);
  const dateRangeLabel = `Last ${daysBack} days (since ${since.toLocaleDateString()})`;
  return {
    since,
    until: null,
    dateRangeLabel,
    rangeSlug: null,
    logLines: [`📅 Fetching activity from the last ${daysBack} days (since ${since.toLocaleDateString()})\n`],
  };
}

function printUsage() {
  console.error(
    '   Usage: node linear_queries_developer.js [email] [days|all] ' +
    '[--last-months N] [--year YYYY] [--from YYYY-MM-DD] [--to YYYY-MM-DD] ' +
    '[--include-archived] [--export]'
  );
}

function readNextFlagValue(args, index, flag) {
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    console.error(`❌ Missing value for ${flag}`);
    printUsage();
    process.exit(1);
  }
  return value;
}

// Main execution
async function main() {
  const args = process.argv.slice(2);

  let userEmail = process.env.USER_EMAIL || null;
  let daysBack = 30;
  let lastMonths = null;
  let year = null;
  let fromStr = null;
  let toStr = null;
  let daysBackExplicit = false;
  let includeArchived =
    process.env.INCLUDE_ARCHIVED_ISSUES === '1' ||
    process.env.INCLUDE_ARCHIVED_ISSUES === 'true';
  let exportJson = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--last-months') {
      const raw = readNextFlagValue(args, i, arg);
      const months = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || months < 1) {
        console.error(`❌ Invalid --last-months value: ${raw}. Use a positive integer (e.g. 6).`);
        process.exit(1);
      }
      lastMonths = months;
      i++;
    } else if (arg === '--year') {
      const raw = readNextFlagValue(args, i, arg);
      if (!/^\d{4}$/.test(raw)) {
        console.error(`❌ Invalid --year value: ${raw}. Use a 4-digit year (e.g. 2026).`);
        process.exit(1);
      }
      year = parseInt(raw, 10);
      i++;
    } else if (arg === '--from') {
      fromStr = readNextFlagValue(args, i, arg);
      i++;
    } else if (arg === '--to') {
      toStr = readNextFlagValue(args, i, arg);
      i++;
    } else if (arg === '--include-archived') {
      includeArchived = true;
    } else if (arg === '--export' || arg === '--json') {
      exportJson = true;
    } else if (arg.startsWith('--')) {
      console.error(`❌ Unknown option: ${arg}`);
      printUsage();
      process.exit(1);
    } else if (arg.includes('@') || (!userEmail && isNaN(parseInt(arg, 10)) && arg.toLowerCase() !== 'all')) {
      // Treat as email (overrides USER_EMAIL)
      userEmail = arg;
    } else if (!daysBackExplicit) {
      if (arg.toLowerCase() === 'all' || arg === '0') {
        daysBack = null;
        daysBackExplicit = true;
      } else {
        const days = parseInt(arg, 10);
        if (isNaN(days)) {
          console.error(`❌ Invalid days argument: ${arg}. Use a number, "all", --last-months N, --year YYYY, or --from/--to`);
          process.exit(1);
        }
        daysBack = days;
        daysBackExplicit = true;
      }
    }
  }

  if (!userEmail) {
    console.error('❌ Please provide a user email as an argument:');
    console.error('   node linear_queries_developer.js user@example.com');
    console.error('   node linear_queries_developer.js user@example.com --year 2026');
    console.error('   node linear_queries_developer.js user@example.com --from 2026-01-01 --to 2026-11-27');
    console.error('\n   Or set USER_EMAIL in your .env file');
    process.exit(1);
  }

  if (daysBackExplicit && (lastMonths !== null || year !== null || fromStr !== null || toStr !== null)) {
    console.error('❌ Cannot combine positional [days|all] with --last-months, --year, or --from/--to.');
    process.exit(1);
  }

  let rangeInfo;
  try {
    rangeInfo = resolveDateRange({ lastMonths, year, fromStr, toStr, daysBack });
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }

  const { since, until, dateRangeLabel, rangeSlug, logLines } = rangeInfo;
  logLines.forEach((line) => console.log(line));

  if (includeArchived) {
    console.log('📦 Including archived issues in issues & comments queries (Linear includeArchived)\n');
  }

  try {
    const activity = await getUserActivity(userEmail, { since, until, limit: 100, includeArchived });

    // Check if we got zero results but there might be activity outside the date range
    const totalActivity = activity.comments.length + activity.issueUpdates.length +
                         activity.issueCreations.length + activity.issueAssignments.length;

    if (totalActivity === 0 && (since || until)) {
      console.log('\n⚠️  No activity found in the specified date range.');
      console.log('   Try running without a date filter to see all activity:');
      console.log(`   node linear_queries_developer.js ${userEmail} all\n`);
    }

    // Show summary in console
    displaySummary(activity, dateRangeLabel);

    // Show loading spinner while generating and saving report
    const spinner = createSpinner('Generating report');
    spinner.start();

    try {
      let textFilename = null;
      let jsonFilename = null;
      if (rangeSlug) {
        const userSlug = activity.user.email.split('@')[0].replace(/[^a-z0-9]/gi, '_');
        textFilename = `activity_report_${userSlug}_${rangeSlug}.txt`;
        jsonFilename = `activity_report_${userSlug}_${rangeSlug}.json`;
      }

      const reportFile = await exportActivityToText(activity, textFilename, dateRangeLabel);

      let jsonFile = null;
      if (exportJson) {
        jsonFile = await exportActivityToJSON(activity, jsonFilename);
      }

      spinner.stop();
      console.log(`\n✅ Report saved to: ${reportFile}`);
      if (jsonFile) {
        console.log(`✅ JSON exported to: ${jsonFile}`);
      }
      console.log('');
    } catch (err) {
      spinner.stop();
      throw err;
    }
  } catch (error) {
    console.error('❌ Error:', error.message);
    process.exit(1);
  }
}

// Run if this file is executed directly (not imported)
const isMainModule = import.meta.url === `file://${process.argv[1]}` ||
                     process.argv[1]?.endsWith('linear_queries_developer.js') ||
                     process.argv[1]?.endsWith('linear_queries.js');
if (isMainModule) {
  main();
}

export {
  getUserActivity,
  displayActivity,
  displaySummary,
  exportActivityToJSON,
  exportActivityToText,
  generateTextReport,
  getLastCompletedMonthsRange,
  getYearRange,
  parseIsoDateBoundary,
  resolveDateRange,
  fetchAllPages,
};