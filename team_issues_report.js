import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import readline from 'node:readline/promises';
import { createLinearClient } from './linear_client.js';
import { getYearRange } from './date_utils.js';

const linearClient = createLinearClient();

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
 * Get all users from Linear workspace
 */
async function getAllUsers() {
  const spinner = createSpinner('Fetching all users');
  spinner.start();
  
  let hasNextPage = true;
  let after = null;
  const allUsers = [];
  
  while (hasNextPage) {
    const usersResponse = await linearClient.users({
      first: 50,
      ...(after && { after }),
    });
    
    allUsers.push(...usersResponse.nodes);
    hasNextPage = usersResponse.pageInfo.hasNextPage;
    after = usersResponse.pageInfo.endCursor;
  }
  
  spinner.stop();
  console.log(`   Found ${allUsers.length} users in workspace\n`);
  
  return allUsers;
}

/**
 * Find users by email addresses
 */
function findUsersByEmails(allUsers, emails) {
  const foundUsers = [];
  const notFound = [];
  
  for (const email of emails) {
    const user = allUsers.find(u => 
      u.email && u.email.toLowerCase() === email.toLowerCase()
    );
    
    if (user) {
      foundUsers.push(user);
    } else {
      // Try partial match
      const partialMatch = allUsers.find(u => 
        u.email && u.email.toLowerCase().includes(email.toLowerCase())
      );
      
      if (partialMatch) {
        foundUsers.push(partialMatch);
      } else {
        notFound.push(email);
      }
    }
  }
  
  if (notFound.length > 0) {
    console.warn(`\n⚠️  Warning: Could not find users with emails:`);
    notFound.forEach(email => console.warn(`   - ${email}`));
    console.warn('');
  }
  
  return foundUsers;
}

/**
 * Get issue statistics for a user
 */
async function getUserIssueStats(user, options = {}) {
  const { since, until, limit = 250 } = options;
  
  const stats = {
    userId: user.id,
    userName: user.name,
    userEmail: user.email,
    assigned: 0,
    created: 0,
    completed: 0,
    estimatedPoints: 0,
    totalHandled: 0,
  };
  
  // Get issues assigned to user
  const assignedFilter = {
    assignee: { id: { eq: user.id } },
  };
  if (since) {
    assignedFilter.updatedAt = { gte: since };
  }
  if (until) {
    if (assignedFilter.updatedAt) {
      assignedFilter.updatedAt = { ...assignedFilter.updatedAt, lte: until };
    } else {
      assignedFilter.updatedAt = { lte: until };
    }
  }
  
  let hasNextPage = true;
  let after = null;
  let assignedCount = 0;
  let assignedIssuesList = []; // Store issues to check for PRs
  
  while (hasNextPage) {
    const assignedIssues = await linearClient.issues({
      filter: assignedFilter,
      first: limit,
      ...(after && { after }),
    });
    
    assignedCount += assignedIssues.nodes.length;
    assignedIssuesList.push(...assignedIssues.nodes);
    hasNextPage = assignedIssues.pageInfo.hasNextPage;
    after = assignedIssues.pageInfo.endCursor;
    
    // Safety check to avoid infinite loops
    if (assignedIssues.nodes.length === 0) break;
  }
  
  stats.assigned = assignedCount;
  
  // Check assigned issues for completed status and sum estimated points
  let completedCount = 0;
  let estimatedPoints = 0;
  for (const issue of assignedIssuesList) {
    // Check if issue is completed
    const state = await issue.state;
    if (state && (state.name === 'Done' || state.name === 'Completed' || state.name === 'Merged' || state.name === 'Canceled')) {
      completedCount++;
    }
    // Sum estimated points
    try {
      const estimate = await issue.estimate;
      if (estimate !== null && estimate !== undefined && typeof estimate === 'number') {
        estimatedPoints += estimate;
      }
    } catch (e) {
      // Estimate might not be available or accessible, skip it
    }
  }
  
  // Get issues created by user
  const createdFilter = {
    creator: { id: { eq: user.id } },
  };
  if (since) {
    createdFilter.createdAt = { gte: since };
  }
  if (until) {
    if (createdFilter.createdAt) {
      createdFilter.createdAt = { ...createdFilter.createdAt, lte: until };
    } else {
      createdFilter.createdAt = { lte: until };
    }
  }
  
  hasNextPage = true;
  after = null;
  let createdCount = 0;
  let createdIssuesList = []; // Store issues to check for PRs
  
  while (hasNextPage) {
    const createdIssues = await linearClient.issues({
      filter: createdFilter,
      first: limit,
      ...(after && { after }),
    });
    
    createdCount += createdIssues.nodes.length;
    createdIssuesList.push(...createdIssues.nodes);
    hasNextPage = createdIssues.pageInfo.hasNextPage;
    after = createdIssues.pageInfo.endCursor;
    
    // Safety check to avoid infinite loops
    if (createdIssues.nodes.length === 0) break;
  }
  
  stats.created = createdCount;
  
  // Check created issues for completed status and estimated points (avoid double counting if same issue)
  const checkedIssueIds = new Set(assignedIssuesList.map(i => i.id));
  for (const issue of createdIssuesList) {
    if (!checkedIssueIds.has(issue.id)) {
      // Check if issue is completed
      const state = await issue.state;
      if (state && (state.name === 'Done' || state.name === 'Completed' || state.name === 'Merged' || state.name === 'Canceled')) {
        completedCount++;
      }
      // Sum estimated points (only if not already counted from assigned issues)
      try {
        const estimate = await issue.estimate;
        if (estimate !== null && estimate !== undefined && typeof estimate === 'number') {
          estimatedPoints += estimate;
        }
      } catch (e) {
        // Estimate might not be available or accessible, skip it
      }
    }
  }
  
  stats.completed = completedCount;
  stats.estimatedPoints = estimatedPoints;
  
  // Total handled = assigned + created (we'll deduplicate if needed)
  // For now, we'll count them separately and show both
  stats.totalHandled = stats.assigned + stats.created;
  
  return stats;
}

/**
 * Format a date range object for console/file report headers
 */
function formatDateRangeLabel({ since, until, monthName, rangeLabel } = {}) {
  if (rangeLabel) return rangeLabel;
  if (monthName) return monthName;
  if (since && until) {
    return `${new Date(since).toLocaleDateString()} to ${new Date(until).toLocaleDateString()}`;
  }
  if (since) {
    return `Since ${new Date(since).toLocaleDateString()}`;
  }
  return 'All time';
}

/**
 * Generate team issues report
 */
async function generateTeamIssuesReport(teamEmails = null, options = {}) {
  const { since, until, limit = 250, monthName, rangeLabel } = options;
  
  console.log('\n' + '='.repeat(80));
  console.log('📊 TEAM ISSUES REPORT');
  console.log('='.repeat(80));
  console.log(`📅 Date Range: ${formatDateRangeLabel({ since, until, monthName, rangeLabel })}\n`);
  
  // Get all users
  const allUsers = await getAllUsers();
  
  // Determine which users to report on
  let targetUsers = [];
  
  if (teamEmails && teamEmails.length > 0) {
    console.log(`👥 Finding team members from provided emails...\n`);
    targetUsers = findUsersByEmails(allUsers, teamEmails);
  } else {
    console.log(`👥 Using all users in workspace...\n`);
    targetUsers = allUsers;
  }
  
  if (targetUsers.length === 0) {
    console.error('❌ No users found to generate report for');
    return null;
  }
  
  console.log(`📈 Generating report for ${targetUsers.length} developer(s)...\n`);
  
  // Get stats for each user
  const teamStats = [];
  
  for (let i = 0; i < targetUsers.length; i++) {
    const user = targetUsers[i];
    const spinner = createSpinner(`Processing ${user.name} (${i + 1}/${targetUsers.length})`);
    spinner.start();
    
    try {
      const stats = await getUserIssueStats(user, { since, until, limit });
      teamStats.push(stats);
      spinner.stop();
    } catch (error) {
      spinner.stop();
      console.error(`\n❌ Error processing ${user.name}: ${error.message}`);
      // Continue with other users
    }
  }
  
  // Sort by total handled (descending)
  teamStats.sort((a, b) => b.totalHandled - a.totalHandled);
  
  return {
    generatedAt: new Date().toISOString(),
    dateRange: {
      since: since ? since.toISOString() : null,
      until: until ? until.toISOString() : null,
      monthName: monthName || null,
      rangeLabel: rangeLabel || null,
    },
    teamStats,
    summary: {
      totalDevelopers: teamStats.length,
      totalIssuesAssigned: teamStats.reduce((sum, s) => sum + s.assigned, 0),
      totalIssuesCreated: teamStats.reduce((sum, s) => sum + s.created, 0),
      totalIssuesCompleted: teamStats.reduce((sum, s) => sum + s.completed, 0),
      totalEstimatedPoints: teamStats.reduce((sum, s) => sum + s.estimatedPoints, 0),
      totalIssuesHandled: teamStats.reduce((sum, s) => sum + s.totalHandled, 0),
    },
  };
}

/**
 * Display report in console
 */
function displayReport(report) {
  if (!report) return;
  
  console.log('\n' + '='.repeat(80));
  console.log('📊 TEAM ISSUES REPORT');
  console.log('='.repeat(80));
  console.log(`Generated: ${new Date(report.generatedAt).toLocaleString()}`);
  console.log(`Date Range: ${formatDateRangeLabel(report.dateRange)}`);
  console.log('='.repeat(80) + '\n');
  
  // Display summary
  console.log('📈 SUMMARY:');
  console.log(`   Total Developers: ${report.summary.totalDevelopers}`);
  console.log(`   Total Issues Assigned: ${report.summary.totalIssuesAssigned}`);
  console.log(`   Total Issues Created: ${report.summary.totalIssuesCreated}`);
  console.log(`   Total Issues Completed: ${report.summary.totalIssuesCompleted}`);
  console.log(`   Total Estimated Points: ${report.summary.totalEstimatedPoints}`);
  console.log(`   Total Issues Handled: ${report.summary.totalIssuesHandled}`);
  console.log('');
  
  // Display per-developer stats
  console.log('👥 DEVELOPER STATISTICS:\n');
  
  if (report.teamStats.length === 0) {
    console.log('   No data found for the specified criteria.\n');
    return;
  }
  
  // Calculate column widths for formatting
  const maxNameLength = Math.max(
    ...report.teamStats.map(s => s.userName.length),
    'Developer Name'.length
  );
  
  // Header
  console.log('   ' + 
    'Developer Name'.padEnd(maxNameLength + 2) + 
    'Assigned'.padStart(12) + 
    'Created'.padStart(12) + 
    'Completed'.padStart(12) + 
    'Est. Points'.padStart(12) + 
    'Total'.padStart(12)
  );
  console.log('   ' + '-'.repeat(maxNameLength + 2 + 12 + 12 + 12 + 12 + 12));
  
  // Data rows
  report.teamStats.forEach(stats => {
    console.log('   ' + 
      stats.userName.padEnd(maxNameLength + 2) + 
      stats.assigned.toString().padStart(12) + 
      stats.created.toString().padStart(12) + 
      stats.completed.toString().padStart(12) + 
      stats.estimatedPoints.toString().padStart(12) + 
      stats.totalHandled.toString().padStart(12)
    );
  });
  
  // Calculate totals
  const totalAssigned = report.teamStats.reduce((sum, s) => sum + s.assigned, 0);
  const totalCreated = report.teamStats.reduce((sum, s) => sum + s.created, 0);
  const totalCompleted = report.teamStats.reduce((sum, s) => sum + s.completed, 0);
  const totalEstimatedPoints = report.teamStats.reduce((sum, s) => sum + s.estimatedPoints, 0);
  const totalHandled = report.teamStats.reduce((sum, s) => sum + s.totalHandled, 0);
  
  // Totals row
  console.log('   ' + '-'.repeat(maxNameLength + 2 + 12 + 12 + 12 + 12 + 12));
  console.log('   ' + 
    'TOTAL'.padEnd(maxNameLength + 2) + 
    totalAssigned.toString().padStart(12) + 
    totalCreated.toString().padStart(12) + 
    totalCompleted.toString().padStart(12) + 
    totalEstimatedPoints.toString().padStart(12) + 
    totalHandled.toString().padStart(12)
  );
  
  console.log('\n' + '='.repeat(80) + '\n');
}

/**
 * Generate text report
 */
function generateTextReport(report) {
  if (!report) return '';
  
  let text = '\n' + '='.repeat(80) + '\n';
  text += '📊 TEAM ISSUES REPORT\n';
  text += '='.repeat(80) + '\n';
  text += `Generated: ${new Date(report.generatedAt).toLocaleString()}\n`;
  text += `Date Range: ${formatDateRangeLabel(report.dateRange)}\n`;
  text += '='.repeat(80) + '\n\n';
  
  // Summary
  text += '📈 SUMMARY:\n';
  text += `   Total Developers: ${report.summary.totalDevelopers}\n`;
  text += `   Total Issues Assigned: ${report.summary.totalIssuesAssigned}\n`;
  text += `   Total Issues Created: ${report.summary.totalIssuesCreated}\n`;
  text += `   Total Issues Completed: ${report.summary.totalIssuesCompleted}\n`;
  text += `   Total Estimated Points: ${report.summary.totalEstimatedPoints}\n`;
  text += `   Total Issues Handled: ${report.summary.totalIssuesHandled}\n`;
  text += '\n';
  
  // Per-developer stats
  text += '👥 DEVELOPER STATISTICS:\n\n';
  
  if (report.teamStats.length === 0) {
    text += '   No data found for the specified criteria.\n\n';
    return text;
  }
  
  // Calculate column widths
  const maxNameLength = Math.max(
    ...report.teamStats.map(s => s.userName.length),
    'Developer Name'.length
  );
  
  // Header
  text += '   ' + 
    'Developer Name'.padEnd(maxNameLength + 2) + 
    'Assigned'.padStart(12) + 
    'Created'.padStart(12) + 
    'Completed'.padStart(12) + 
    'Est. Points'.padStart(12) + 
    'Total'.padStart(12) + 
    '\n';
  text += '   ' + '-'.repeat(maxNameLength + 2 + 12 + 12 + 12 + 12 + 12) + '\n';
  
  // Data rows
  report.teamStats.forEach(stats => {
    text += '   ' + 
      stats.userName.padEnd(maxNameLength + 2) + 
      stats.assigned.toString().padStart(12) + 
      stats.created.toString().padStart(12) + 
      stats.completed.toString().padStart(12) + 
      stats.estimatedPoints.toString().padStart(12) + 
      stats.totalHandled.toString().padStart(12) + 
      '\n';
  });
  
  // Calculate totals
  const totalAssigned = report.teamStats.reduce((sum, s) => sum + s.assigned, 0);
  const totalCreated = report.teamStats.reduce((sum, s) => sum + s.created, 0);
  const totalCompleted = report.teamStats.reduce((sum, s) => sum + s.completed, 0);
  const totalEstimatedPoints = report.teamStats.reduce((sum, s) => sum + s.estimatedPoints, 0);
  const totalHandled = report.teamStats.reduce((sum, s) => sum + s.totalHandled, 0);
  
  // Totals row
  text += '   ' + '-'.repeat(maxNameLength + 2 + 12 + 12 + 12 + 12 + 12) + '\n';
  text += '   ' + 
    'TOTAL'.padEnd(maxNameLength + 2) + 
    totalAssigned.toString().padStart(12) + 
    totalCreated.toString().padStart(12) + 
    totalCompleted.toString().padStart(12) + 
    totalEstimatedPoints.toString().padStart(12) + 
    totalHandled.toString().padStart(12) + 
    '\n';
  
  text += '\n' + '='.repeat(80) + '\n';
  
  return text;
}

/**
 * Export report to text file
 */
async function exportReportToText(report, filename = null) {
  if (!report) return null;
  
  // Create reports directory if it doesn't exist
  const reportsDir = 'reports';
  try {
    await fs.mkdir(reportsDir, { recursive: true });
  } catch (err) {
    // Directory might already exist, that's fine
  }
  
  if (!filename) {
    const dateStr = new Date().toISOString().split('T')[0];
    filename = `team_issues_report_${dateStr}.txt`;
  }
  
  const filepath = path.join(reportsDir, filename);
  const text = generateTextReport(report);
  await fs.writeFile(filepath, text, 'utf8');
  return filepath;
}

/**
 * Export report to JSON file
 */
async function exportReportToJSON(report, filename = null) {
  if (!report) return null;
  
  // Create reports directory if it doesn't exist
  const reportsDir = 'reports';
  try {
    await fs.mkdir(reportsDir, { recursive: true });
  } catch (err) {
    // Directory might already exist, that's fine
  }
  
  if (!filename) {
    const dateStr = new Date().toISOString().split('T')[0];
    filename = `team_issues_report_${dateStr}.json`;
  }
  
  const filepath = path.join(reportsDir, filename);
  await fs.writeFile(filepath, JSON.stringify(report, null, 2), 'utf8');
  return filepath;
}

/**
 * Parse team emails from environment variable or string
 * Supports comma-separated or space-separated emails
 */
function parseTeamEmails(emailsString) {
  if (!emailsString) return [];
  
  // Split by comma or space, then trim and filter empty strings
  return emailsString
    .split(/[,\s]+/)
    .map(email => email.trim())
    .filter(email => email.length > 0);
}

/**
 * Parse month input and return month and year
 * Supports formats like: "October", "Oct", "10", "2024-10", "October 2024", "Oct 2024", "10/2024"
 */
function parseMonthInput(monthInput) {
  if (!monthInput) return null;
  
  const input = monthInput.trim().toLowerCase();
  const currentYear = new Date().getFullYear();
  let month = null;
  let year = currentYear;
  
  // Month names mapping
  const monthNames = {
    'january': 0, 'jan': 0,
    'february': 1, 'feb': 1,
    'march': 2, 'mar': 2,
    'april': 3, 'apr': 3,
    'may': 4,
    'june': 5, 'jun': 5,
    'july': 6, 'jul': 6,
    'august': 7, 'aug': 7,
    'september': 8, 'sep': 8, 'sept': 8,
    'october': 9, 'oct': 9,
    'november': 10, 'nov': 10,
    'december': 11, 'dec': 11
  };
  
  // Try to parse month name
  for (const [name, num] of Object.entries(monthNames)) {
    if (input.includes(name)) {
      month = num;
      break;
    }
  }
  
  // If not found by name, try to parse as number
  if (month === null) {
    // Try formats like "10", "2024-10", "10/2024", "2024/10"
    const numberMatch = input.match(/(\d{1,2})[\/\-]?(\d{4})?/);
    if (numberMatch) {
      const monthNum = parseInt(numberMatch[1]);
      if (monthNum >= 1 && monthNum <= 12) {
        month = monthNum - 1; // JavaScript months are 0-indexed
      }
      if (numberMatch[2]) {
        year = parseInt(numberMatch[2]);
      }
    }
  } else {
    // If we found month by name, try to extract year
    const yearMatch = input.match(/\b(20\d{2})\b/);
    if (yearMatch) {
      year = parseInt(yearMatch[1]);
    }
  }
  
  if (month === null) {
    return null;
  }
  
  return { month, year };
}

/**
 * Get start and end dates for a given month and year
 */
function getMonthDateRange(month, year) {
  const startDate = new Date(year, month, 1);
  const endDate = new Date(year, month + 1, 0, 23, 59, 59, 999); // Last moment of the month
  
  return { startDate, endDate };
}

/**
 * Format month name for display
 */
function formatMonthName(month, year) {
  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  return `${monthNames[month]} ${year}`;
}

/**
 * When using --all, ask for confirmation (slow / heavy). Prefer TEAM_EMAILS in .env for a focused report.
 * Non-interactive: set TEAM_REPORT_ALL_CONFIRM=1 or pass --yes.
 */
async function confirmWorkspaceWideReport(skipPrompt) {
  if (skipPrompt) {
    console.log('⚠️  --yes: skipping confirmation; reporting on every user in the workspace.\n');
    return true;
  }

  const envConfirm = process.env.TEAM_REPORT_ALL_CONFIRM;
  if (envConfirm === '1' || envConfirm?.toLowerCase() === 'yes') {
    console.log('   Proceeding: TEAM_REPORT_ALL_CONFIRM is set (no prompt).\n');
    return true;
  }

  console.log('\n⚠️  --all includes every user in your Linear workspace.');
  console.log('   This can take a long time and generate many API calls (issues, merged-PR checks, etc.).');
  console.log('   For routine team reports, set TEAM_EMAILS in .env to only the people you care about.\n');

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('❌ This prompt needs an interactive terminal. Options:');
    console.error('   • Set TEAM_EMAILS in .env (recommended)');
    console.error('   • Run with TEAM_REPORT_ALL_CONFIRM=1 if you really need --all in CI');
    console.error('   • Add --yes to skip confirmation (automation only)\n');
    process.exit(1);
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('Type yes to run the full workspace report, or anything else to cancel: ');
    const normalized = answer.trim().toLowerCase();
    return normalized === 'yes' || normalized === 'y';
  } finally {
    rl.close();
  }
}

// Main execution
async function main() {
  // Parse command line arguments
  // Usage: node team_issues_report.js [email1] [email2] ... [--days N] [--month MONTH] [--year YYYY] [--all] [--export] [--yes]
  const args = process.argv.slice(2);
  
  let teamEmails = [];
  let daysBack = 30;
  let daysExplicit = false;
  let since = null;
  let until = null;
  let monthName = null;
  let year = null;
  let rangeLabel = null;
  let useAllUsers = false;
  let exportJson = false;
  let skipAllConfirm = false;
  
  // Check for team emails in .env file first
  const envTeamEmails = process.env.TEAM_EMAILS;
  let emailsFromEnv = false;
  if (envTeamEmails) {
    teamEmails = parseTeamEmails(envTeamEmails);
    emailsFromEnv = true;
    console.log(`📧 Loaded ${teamEmails.length} team member(s) from .env file:`);
    teamEmails.forEach((email, idx) => {
      console.log(`   ${idx + 1}. ${email}`);
    });
    console.log('');
  }
  
  // Check for default days in .env file
  const envDaysBack = process.env.TEAM_DAYS_BACK;
  if (envDaysBack && !args.includes('--days') && !args.includes('--month') && !args.includes('--year')) {
    const parsedDays = parseInt(envDaysBack);
    if (!isNaN(parsedDays)) {
      daysBack = parsedDays;
      console.log(`📅 Using default days from .env: ${daysBack}`);
    }
  }
  
  // Parse command line arguments (these override .env values)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    
    if (arg === '--all') {
      useAllUsers = true;
      teamEmails = []; // Clear emails when using --all
    } else if (arg === '--month') {
      const monthInput = args[i + 1];
      if (!monthInput || monthInput.startsWith('--')) {
        console.error('❌ Missing value for --month');
        process.exit(1);
      }
      const monthInfo = parseMonthInput(monthInput);
      if (!monthInfo) {
        console.error(`❌ Invalid month argument: ${monthInput}`);
        console.error('   Supported formats: "October", "Oct", "10", "2024-10", "October 2024", "Oct 2024", "10/2024"');
        process.exit(1);
      }
      const { startDate, endDate } = getMonthDateRange(monthInfo.month, monthInfo.year);
      since = startDate;
      until = endDate;
      monthName = formatMonthName(monthInfo.month, monthInfo.year);
      i++; // Skip next argument
    } else if (arg === '--year') {
      const rawYear = args[i + 1];
      if (!rawYear || rawYear.startsWith('--')) {
        console.error('❌ Missing value for --year');
        process.exit(1);
      }
      if (!/^\d{4}$/.test(rawYear)) {
        console.error(`❌ Invalid --year value: ${rawYear}. Use a 4-digit year (e.g. 2026).`);
        process.exit(1);
      }
      year = parseInt(rawYear, 10);
      i++; // Skip next argument
    } else if (arg === '--days') {
      const rawDays = args[i + 1];
      if (!rawDays || rawDays.startsWith('--')) {
        console.error('❌ Missing value for --days');
        process.exit(1);
      }
      const days = parseInt(rawDays, 10);
      if (isNaN(days)) {
        console.error(`❌ Invalid days argument: ${rawDays}`);
        process.exit(1);
      }
      daysBack = days;
      daysExplicit = true;
      i++; // Skip next argument
    } else if (arg === '--export' || arg === '--json') {
      exportJson = true;
    } else if (arg === '--yes' || arg === '-y') {
      skipAllConfirm = true;
    } else if (arg.startsWith('--')) {
      console.error(`❌ Unknown option: ${arg}`);
      process.exit(1);
    } else {
      // Command line emails override .env emails
      if (emailsFromEnv) {
        console.log('📧 Overriding .env emails with command line arguments');
        teamEmails = [];
        emailsFromEnv = false;
      }
      teamEmails.push(arg);
    }
  }
  
  const dateModesCount = [
    monthName !== null,
    year !== null,
    daysExplicit,
  ].filter(Boolean).length;
  if (dateModesCount > 1) {
    console.error('❌ Cannot combine --month, --year, and --days. Pick one date range option.');
    process.exit(1);
  }

  // Determine date range
  if (monthName) {
    // Month range is already set above
    rangeLabel = monthName;
    console.log(`📅 Fetching issues for ${monthName}\n`);
  } else if (year !== null) {
    try {
      const yearRange = getYearRange(year);
      since = yearRange.since;
      until = yearRange.until;
      rangeLabel = yearRange.rangeLabel;
      console.log(`📅 ${rangeLabel}`);
      console.log(`   (${since.toLocaleDateString()} → ${until.toLocaleDateString()})\n`);
    } catch (err) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
  } else if (daysBack === 0 || (args.includes('all') && !daysExplicit)) {
    since = null;
    until = null;
    console.log('📅 Fetching ALL issues (no date filter)\n');
  } else {
    since = new Date();
    since.setDate(since.getDate() - daysBack);
    until = null;
    console.log(`📅 Fetching issues from the last ${daysBack} days (since ${since.toLocaleDateString()})\n`);
  }
  
  // Determine which users to report on
  const emailsToUse = useAllUsers ? null : (teamEmails.length > 0 ? teamEmails : null);
  
  if (!useAllUsers && (!emailsToUse || emailsToUse.length === 0)) {
    console.log('ℹ️  No team emails provided.');
    console.log('\nOptions:');
    console.log('  1. Set TEAM_EMAILS in your .env file (comma or space separated)');
    console.log('  2. Use --all to report on all users (interactive confirmation; or --yes / TEAM_REPORT_ALL_CONFIRM=1)');
    console.log('  3. Provide email addresses as command line arguments');
    console.log('\nUsage:');
    console.log('  node team_issues_report.js [email1] [email2] ... [--days N] [--month MONTH] [--year YYYY] [--all] [--export] [--yes]');
    console.log('\nExamples:');
    console.log('  node team_issues_report.js developer1@example.com developer2@example.com');
    console.log('  node team_issues_report.js developer1@example.com --days 60');
    console.log('  node team_issues_report.js --all --days 30');
    console.log('  node team_issues_report.js --all --month October');
    console.log('  node team_issues_report.js --all --month "October 2024"');
    console.log('  node team_issues_report.js --all --month 10/2024');
    console.log('  node team_issues_report.js --all --year 2026');
    console.log('  node team_issues_report.js --all --export');
    console.log('  node team_issues_report.js --all --yes   # skip confirmation (automation)');
    console.log('\nMonth formats supported:');
    console.log('  "October", "Oct", "10", "2024-10", "October 2024", "Oct 2024", "10/2024"');
    console.log('\n.env file example:');
    console.log('  TEAM_EMAILS=developer1@example.com,developer2@example.com,developer3@example.com');
    console.log('  TEAM_DAYS_BACK=30');
    console.log('');
    process.exit(1);
  }
  
  if (useAllUsers) {
    const confirmed = await confirmWorkspaceWideReport(skipAllConfirm);
    if (!confirmed) {
      console.log('\nCancelled. Use TEAM_EMAILS in .env or pass email addresses to limit the report to your team.\n');
      process.exit(0);
    }
  }
  
  try {
    const report = await generateTeamIssuesReport(emailsToUse, { since, until, monthName, rangeLabel, limit: 250 });
    
    if (!report) {
      console.error('❌ Failed to generate report');
      process.exit(1);
    }
    
    // Display report
    displayReport(report);
    
    // Export to file
    const spinner = createSpinner('Saving report');
    spinner.start();
    
    try {
      // Generate filename with month or year slug if applicable
      let textFilename = null;
      let jsonFilename = null;
      if (monthName) {
        const monthSlug = monthName.toLowerCase().replace(/\s+/g, '_');
        textFilename = `team_issues_report_${monthSlug}.txt`;
        if (exportJson) {
          jsonFilename = `team_issues_report_${monthSlug}.json`;
        }
      } else if (year !== null) {
        textFilename = `team_issues_report_${year}.txt`;
        if (exportJson) {
          jsonFilename = `team_issues_report_${year}.json`;
        }
      }
      
      const textFile = await exportReportToText(report, textFilename);
      spinner.stop();
      console.log(`✅ Text report saved to: ${textFile}`);
      
      if (exportJson) {
        const jsonFile = await exportReportToJSON(report, jsonFilename);
        console.log(`✅ JSON report saved to: ${jsonFile}`);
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

// Run if this file is executed directly
const isMainModule = import.meta.url === `file://${process.argv[1]}` || 
                     process.argv[1]?.endsWith('team_issues_report.js');
if (isMainModule) {
  main();
}

export { 
  generateTeamIssuesReport, 
  displayReport, 
  exportReportToText, 
  exportReportToJSON,
  getUserIssueStats,
};

