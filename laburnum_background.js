'use strict';

/**
 * @file background script for grouping selected tabs
 * @author Masataka Yakura
 */

/** @import {ChromeTab, ParsedDate, TabDateInfo} from "./types.js" */

const MERGE_SAME_NAME_CONTEXT_MENU_ID = 'merge-tabs-context-menu';


// ============================================================================
// Utilities: Tab selection and data structures
// ============================================================================

/**
 * Gets all currently selected/highlighted tabs in the current window
 * @returns {Promise<ChromeTab[]>} Array of selected tabs
 */
async function getSelectedTabs() {
	try {
		const tabs = await chrome.tabs.query({ currentWindow: true, highlighted: true });

		console.group('Tabs obtained.');
		tabs.forEach((tab) => console.log(tab.id, tab.url, tab.title));
		console.groupEnd();

		// It's crucial to sort by index to have a predictable starting point
		return tabs.toSorted((a, b) => a.index - b.index);
	}
	catch (error) {
		console.error('Failed to get selected tabs:', error);
		return [];
	}
}

/**
 * Creates initial tab data map with default values for grouping operations
 * Note: This creates a temporary Map for grouping, not a persistent cache
 * @param {ChromeTab[]} tabs - Array of tabs
 * @returns {Map<number, TabDateInfo>} Map of tab IDs to initial tab info
 */
function createEmptyTabDataMap(tabs) {
	return new Map(tabs.map((tab) => [tab.id, {
		tabId: tab.id,
		url: tab.url,
		title: tab.title,
		dateString: null,
		date: null,
		groupId: tab.groupId,
		groupDate: null
	}]));
}


// ============================================================================
// View: Action button UI
// ============================================================================

/**
 * Gets the appropriate icon path based on dark mode.
 * @returns {string}
 */
function getIconPath() {
	// Note: this works only on non-service-worker contexts since its dependance on `window.matchMedia`. This is intentional as there's not really cross-browser way to detect light/dark mode for icon updates.
	if (typeof window !== 'undefined' && 'matchMedia' in window) {
		return window.matchMedia('(prefers-color-scheme: dark)').matches
			? 'icons/icon_white.png'
			: 'icons/icon_black.png';
	}
	return 'icons/icon_gray.png';
}

/**
 * Sets a working indicator badge showing "..." to indicate an operation in progress
 */
async function setWorkingBadge() {
	try {
		await chrome.action.setBadgeText({ text: '...' });
		await chrome.action.setBadgeBackgroundColor({ color: 'hsl(225, 100%, 60%)' });
	}
	catch (error) {
		console.error('Failed to set working badge:', error);
	}
}

/**
 * Displays a temporary badge on the extension icon to indicate success or failure
 * @param {Object} options
 * @param {boolean} [options.success=true] - Whether the operation was successful
 * @see credit: {@link https://github.com/chitsaou/copy-as-markdown}
 */
async function flashBadge({ success = true }) {
	const text = success ? '✔' : '✘';
	const color = success ? 'hsl(135, 70%, 30%)' : 'hsl(0, 80%, 40%)';
	const transparent = 'rgba(0, 0, 0, 0)';
	const timeout = 1000;

	try {
		await chrome.action.setBadgeText({ text: text });
		await chrome.action.setBadgeBackgroundColor({ color: color });

		setTimeout(async () => {
			await chrome.action.setBadgeText({ text: '' });
			await chrome.action.setBadgeBackgroundColor({ color: transparent });
		}, timeout);
	}
	catch (error) {
		console.error('Failed to update badge:', error);
	}
}

/**
 * Updates the extension icon based on dark mode and enables/disables the extension based on the number of selected tabs
 * @todo switch to use `icon_variants` once it's widely supported
 */
async function updateIcon() {
	const icon = getIconPath();
	try {
		await chrome.action.setIcon({ path: icon });

		const tabs = await getSelectedTabs();
		if (tabs.length < 2) {
			await chrome.action.disable();
			return;
		}

		await chrome.action.enable();
	}
	catch (error) {
		console.log(error);
	}
}


// ============================================================================
// Date parsing utilities
// ============================================================================

/**
 * Extracts date from a string (expects YYYY-MM-DD format)
 * @param {string} text - Input string to parse
 * @returns {ParsedDate | null} Parsed date object or null if no valid date found
 */
function extractDate(text) {
	if (!text) return null;

	const match = text.match(/(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})/);
	if (match) {
		const { year, month, day } = match.groups;
		return { year, month, day };
	}
	return null;
}

/**
 * Creates a comparable Date object from a ParsedDate object
 * Returns null if the date is invalid or incomplete
 * @param {ParsedDate | null} dateObj
 * @returns {Date | null}
 */
function getComparableDate(dateObj) {
	// Only a year is strictly required. Month and day can default to 1.
	if (!dateObj || dateObj.year == null) {
		return null;
	}
	// Month is 0-indexed, so we default to month 1 (January) and day 1.
	return new Date(Date.UTC(dateObj.year, (dateObj.month || 1) - 1, dateObj.day || 1));
}


// ============================================================================
// Tab group utilities
// ============================================================================

/**
 * Fetches tab group information and adds group dates to tab info map
 * @param {ChromeTab[]} tabs - Array of tabs
 * @param {Map<number, TabDateInfo>} tabInfoMap - Tab info map to update
 * @returns {Promise<void>}
 */
async function fetchTabGroupDates(tabs, tabInfoMap) {
	const groupIds = [...new Set(tabs.map((tab) => tab.groupId).filter((id) => id !== chrome.tabGroups.TAB_GROUP_ID_NONE))];

	if (groupIds.length === 0) return;

	try {
		const results = await Promise.allSettled(groupIds.map((id) => chrome.tabGroups.get(id)));
		const groupDateMap = new Map();

		for (const result of results) {
			if (result.status !== 'fulfilled') continue;
			const group = result.value;
			const groupDate = extractDate(group.title);
			groupDateMap.set(group.id, groupDate);
		}

		// Add group dates to tab info
		for (const [tabId, tabInfo] of tabInfoMap) {
			if (tabInfo.groupId && groupDateMap.has(tabInfo.groupId)) {
				tabInfo.groupDate = groupDateMap.get(tabInfo.groupId);
			}
		}
	}
	catch (error) {
		console.error('Failed to fetch tab group information:', error);
	}
}

/**
 * Groups tabs into a mapping from date key to array of tab IDs.
 * Tabs without valid dates are grouped under `'undated'`.
 * Uses group dates for grouped tabs, individual dates for ungrouped tabs.
 * @param {ChromeTab[]} tabs
 * @param {Map<number, TabDateInfo>} tabDataMap
 * @returns {Object<string, number[]>}
 */
function makeDateTabGroups(tabs, tabDataMap) {
	const tabGroups = {};
	tabs.forEach((tab) => {
		const tabInfo = tabDataMap.get(tab.id);
		// Use group date if tab is in a group, otherwise use individual tab date
		const date = tabInfo?.groupDate || tabInfo?.date;

		if (date && date.year) {
			const month = String(date.month || 1).padStart(2, '0');
			const day = String(date.day || 1).padStart(2, '0');
			const dateKey = `${date.year}-${month}-${day}`;
			if (!tabGroups[dateKey]) {
				tabGroups[dateKey] = [];
			}
			tabGroups[dateKey].push(tab.id);
		}
		else {
			if (!tabGroups['']) {
				tabGroups[''] = [];
			}
			tabGroups[''].push(tab.id);
		}
	});
	return tabGroups;
}


// ============================================================================
// Data fetching from Heliotropium extension
// ============================================================================

/**
 * Fetches individual tab dates from Heliotropium extension
 * @param {ChromeTab[]} tabs - Array of tabs
 * @param {Map<number, TabDateInfo>} tabInfoMap - Tab info map to update
 * @returns {Promise<void>}
 * @see for Heliotropium see: {@link https://github.com/myakura/heliotropium}
 */
async function fetchHeliotropiumDates(tabs, tabInfoMap) {
	const tabIds = tabs.map((tab) => tab.id);
	const manifest = chrome.runtime.getManifest();
	const heliotropiumConfig = manifest.externals?.heliotropium;

	if (!heliotropiumConfig) {
		console.error("Heliotropium configuration is missing in manifest.json");
		return;
	}

	const { FIREFOX_EXTENSION_ID, CHROME_EXTENSION_ID } = heliotropiumConfig;
	const extensionId = navigator.userAgent.includes('Firefox')
		? FIREFOX_EXTENSION_ID
		: CHROME_EXTENSION_ID;

	try {
		const response = await chrome.runtime.sendMessage(extensionId, { action: 'get-dates', tabIds });

		if (response && !response.error && Array.isArray(response.data)) {
			const dateMap = new Map(response.data.map((item) => [item.tabId, item]));
			// Merge fetched data with fallback data to ensure all tabs are included.
			for (const tab of tabs) {
				if (dateMap.has(tab.id)) {
					const existing = tabInfoMap.get(tab.id);
					const fetched = dateMap.get(tab.id);
					tabInfoMap.set(tab.id, { ...existing, ...fetched });
				}
			}
		}
		else {
			console.log('No response, error, or invalid data from Heliotropium:', response?.error || response);
		}
	}
	catch (error) {
		console.log('Failed to fetch tab dates. Heliotropium might not be installed.', error);
	}
}

/**
 * Fetches date information for tabs using Heliotropium extension and tab group titles
 * @param {ChromeTab[]} tabs
 * @returns {Promise<Map<number, TabDateInfo>>} Map for tab dates including group information
 */
async function fetchTabDates(tabs) {
	const tabInfoMap = createEmptyTabDataMap(tabs);
	await fetchTabGroupDates(tabs, tabInfoMap);
	await fetchHeliotropiumDates(tabs, tabInfoMap);
	return tabInfoMap;
}


// ============================================================================
// Tab grouping
// ============================================================================

/**
 * A robust, shared function to sort tabs by date, considering both individual tab dates and group dates.
 * @param {ChromeTab[]} tabs
 * @param {Map<number, TabDateInfo>} tabDataMap - The map of tabIDs to date info including group information.
 * @param {'end' | 'start' | 'preserve'} undatedPlacement - How to handle tabs without a date.
 * - 'start': Move all undated tabs to the beginning.
 * - 'end': Move all undated tabs to the end.
 * - 'preserve': Keep the original relative order of undated tabs.
 * @returns {ChromeTab[]} A new, sorted array of tabs.
 */
function sortTabsByDate(tabs, tabDataMap, undatedPlacement = 'end') {
	console.log('Sorting tabs by date...');
	console.log('Tab data map:', tabDataMap);
	console.log('Current tab ids:', tabs.map((tab) => tab.id));

	const sortedTabs = tabs.toSorted((a, b) => {
		const tabInfoA = tabDataMap.get(a.id);
		const tabInfoB = tabDataMap.get(b.id);

		// Get dates - use group date if tab is in a group, otherwise use individual tab date
		const dateA = tabInfoA?.groupDate
			? getComparableDate(tabInfoA.groupDate)
			: getComparableDate(tabInfoA?.date);
		const dateB = tabInfoB?.groupDate
			? getComparableDate(tabInfoB.groupDate)
			: getComparableDate(tabInfoB?.date);

		// Both have dates: sort chronologically
		if (dateA && dateB) {
			// If both tabs are in the same group, preserve their relative order
			if (a.groupId === b.groupId && a.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
				return a.index - b.index;
			}
			return dateA - dateB;
		}

		// Neither has a date: preserve original relative order
		if (!dateA && !dateB) {
			// If both tabs are in the same group, preserve their relative order
			if (a.groupId === b.groupId && a.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
				return a.index - b.index;
			}
			return 0;
		}

		// One is undated
		if (!dateA) { return undatedPlacement === 'start' ? -1 : 1; }
		if (!dateB) { return undatedPlacement === 'start' ? 1 : -1; }

		// If we reach here, both are either dated or undated
		if (undatedPlacement === 'preserve') {
			if (dateA) return -1; // Only A has a date, A comes first
			if (dateB) return 1;  // Only B has a date, B comes first
		}

		return 0;
	});

	console.log('Sorted tab ids:', sortedTabs.map((tab) => tab.id));
	return sortedTabs;
}

/**
 * Groups the currently selected tabs
 */
async function groupSelectedTabs() {
	try {
		const tabs = await getSelectedTabs();
		if (!tabs || tabs.length === 0) {
			console.log('No tabs found.');
			await flashBadge({ success: false });
			return;
		}

		console.group('Grouping tabs...');
		tabs.forEach((tab) => console.log(tab.url));
		console.groupEnd();

		await chrome.tabs.group({
			tabIds: tabs.map((tab) => tab.id),
		});

		console.log('Grouped!');
		await flashBadge({ success: true });
	}
	catch (error) {
		console.log(error);
		await flashBadge({ success: false });
	}
}

/**
 * Groups the currently selected tabs by date
 */
async function groupSelectedTabsByDate() {
	await setWorkingBadge();
	const tabs = await getSelectedTabs();
	if (tabs.length < 2) {
		await flashBadge({ success: false });
		return;
	}

	try {
		const tabDataMap = await fetchTabDates(tabs);
		const sortedTabs = sortTabsByDate(tabs, tabDataMap, 'start');
		const tabGroups = makeDateTabGroups(sortedTabs, tabDataMap);

		const hasDatedGroup = Object.keys(tabGroups).some((dateKey) => dateKey !== '');
		if (!hasDatedGroup) {
			console.log('No dates found for selected tabs; skipping grouping.');
			await flashBadge({ success: false });
			return;
		}

		const groupPromises = Object.entries(tabGroups).map(async ([dateKey, tabIds]) => {
			if (tabIds.length === 0) return;
			const groupId = await chrome.tabs.group({ tabIds });
			if (dateKey !== '') {
				await chrome.tabGroups.update(groupId, { title: dateKey });
			}
		});

		await Promise.all(groupPromises);
		await flashBadge({ success: true });
	}
	catch (error) {
		console.error('Error grouping tabs by date:', error);
		await flashBadge({ success: false });
	}
}

/**
 * Groups all tab groups in a window by their title and sorts them by their position.
 * @param {number} windowId - The ID of the window to query.
 * @returns {Promise<Object.<string, chrome.tabGroups.TabGroup[]>>} A map where keys are group titles and values are arrays of sorted group objects.
 */
async function getSortedGroupsByTitle(windowId) {
	const allTabs = await chrome.tabs.query({ windowId });
	const allGroups = await chrome.tabGroups.query({ windowId });

	// map groupId -> group details with running minIndex
	const groupDetails = new Map(
		allGroups.map((group) => [group.id, { ...group, minIndex: Infinity }]),
	);

	// group tabs by their groupId
	const tabsByGroup = Object.groupBy(
		allTabs.filter((tab) => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE),
		(tab) => tab.groupId,
	);

	// compute min tab index per group
	for (const [groupId, groupedTabs] of Object.entries(tabsByGroup)) {
		const group = groupDetails.get(Number(groupId));
		if (!group) continue;
		group.minIndex = Math.min(...groupedTabs.map((tab) => tab.index));
	}

	const sortedGroups = [...groupDetails.values()]
		.filter((group) => group.minIndex !== Infinity)
		.toSorted((a, b) => a.minIndex - b.minIndex);

	return Object.groupBy(sortedGroups, (group) => group.title || '');
}

/**
 * Creates a merge plan based on selected groups.
 * @param {Object.<string, chrome.tabGroups.TabGroup[]>} groupsByTitle - A map of groups organized by title.
 * @param {Set<number>} selectedGroupIds - A set of IDs of currently selected groups.
 * @returns {Map<number, Set<number>>} A map where keys are target group IDs and values are sets of source group IDs to be merged.
 */
function getMergePlan(groupsByTitle, selectedGroupIds) {
	const finalMergePlan = new Map();

	for (const [title, sortedGroups] of Object.entries(groupsByTitle)) {
		if (!title || sortedGroups.length < 2) continue;

		let mergedAnyForTitle = false;
		let anchorIndex = 0;
		for (let i = 1; i < sortedGroups.length; i++) {
			const group = sortedGroups[i];
			if (!selectedGroupIds.has(group.id)) {
				anchorIndex = i;
				continue;
			}

			const targetGroupId = sortedGroups[anchorIndex].id;
			if (!finalMergePlan.has(targetGroupId)) {
				finalMergePlan.set(targetGroupId, new Set());
			}
			if (group.id !== targetGroupId) {
				finalMergePlan.get(targetGroupId).add(group.id);
				mergedAnyForTitle = true;
			}
		}

		if (!mergedAnyForTitle && selectedGroupIds.has(sortedGroups[0].id)) {
			const targetGroupId = sortedGroups[0].id;
			const sources = new Set(sortedGroups.slice(1).map((group) => group.id));
			if (sources.size > 0) {
				finalMergePlan.set(targetGroupId, sources);
			}
		}
	}

	return finalMergePlan;
}

/**
 * Executes the merge plan by moving tabs.
 * @param {Map<number, Set<number>>} mergePlan - The merge plan to execute.
 * @returns {Promise<boolean>} A promise that resolves to true if any tabs were merged, false otherwise.
 */
async function executeMergePlan(mergePlan) {
	if (mergePlan.size === 0) {
		await flashBadge({ success: false });
		return false;
	}

	let merged = false;
	for (const [targetGroupId, sourceGroupIds] of mergePlan.entries()) {
		const tabIdsToMove = [];
		for (const sourceGroupId of sourceGroupIds) {
			const tabs = await chrome.tabs.query({ groupId: sourceGroupId });
			tabIdsToMove.push(...tabs.map((tab) => tab.id));
		}
		if (tabIdsToMove.length > 0) {
			await chrome.tabs.group({
				groupId: targetGroupId,
				tabIds: tabIdsToMove,
			});
			merged = true;
		}
	}

	await flashBadge({ success: merged });
	return merged;
}

/**
 * Merge tab groups with the same name
 * @param {ChromeTab | ChromeTab[]} tabs The tab or tabs that the action is invoked on.
 */
async function mergeTabsWithSameName(tabs) {
	await setWorkingBadge();

	const tabArray = Array.isArray(tabs) ? tabs : [tabs];
	if (tabArray.length === 0) {
		await flashBadge({ success: false });
		return;
	}

	const selectedGroupIds = new Set(
		tabArray
			.filter((tab) => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)
			.map((tab) => tab.groupId),
	);
	if (selectedGroupIds.size === 0) {
		await flashBadge({ success: false });
		return;
	}

	try {
		const windowId = tabArray[0].windowId;
		const groupsByTitle = await getSortedGroupsByTitle(windowId);
		const mergePlan = getMergePlan(groupsByTitle, selectedGroupIds);
		await executeMergePlan(mergePlan);
	}
	catch (error) {
		console.error('Failed to merge tabs:', error);
		await flashBadge({ success: false });
	}
}


// ============================================================================
// Controller: Main actions
// ============================================================================

/**
 * Main grouping action triggered by extension icon click
 * Groups tabs by date if heliotropium is installed/configured, or if tabs have group dates
 * @returns {Promise<void>}
 */
async function mainGroupAction() {
	// fixme: use `groupSelectedTabs()` by default. change to `groupSelectedTabsByDate()` if heliotropium is installed
	await groupSelectedTabsByDate();
}


// ============================================================================
// Event listeners
// ============================================================================

chrome.action.onClicked.addListener(mainGroupAction);

chrome.commands.onCommand.addListener(async (command) => {
	if (command === 'group-tabs') {
		await groupSelectedTabs();
	}
	if (command === 'group-tabs-by-date') {
		await groupSelectedTabsByDate();
	}
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
	if (info.menuItemId === MERGE_SAME_NAME_CONTEXT_MENU_ID) {
		const tabsForMerge = tab && !tab.highlighted ? tab : await getSelectedTabs();
		await mergeTabsWithSameName(tabsForMerge);
	}
});

chrome.runtime.onInstalled.addListener(() => {
	// The 'tab' context is supported in Firefox and Chrome 150+ (Chromium Issues
	// 40246822 / 498631043); Chrome 149 and earlier throw a synchronous TypeError.
	try {
		chrome.contextMenus.create({
			id: MERGE_SAME_NAME_CONTEXT_MENU_ID,
			title: 'Merge with same name group',
			contexts: ['tab'],
		}, () => {
			if (chrome.runtime.lastError) {
				console.error('contextMenus.create skipped:', chrome.runtime.lastError);
			}
		});
	}
	catch (error) {
		console.warn('Tab context menu is not supported in this browser version:', error);
	}
});

// Icon updates
chrome.windows.onFocusChanged.addListener(async () => {
	await updateIcon();
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
	console.log('Tab activated:', tabId);
	await updateIcon();
});

chrome.tabs.onHighlighted.addListener(async ({ tabIds }) => {
	console.log('Tab highlighted:', tabIds);
	await updateIcon();
});



// ============================================================================
// Initialization
// ============================================================================

// Note: top-level await is not supported in service workers so this function cannot be an async function, thus being a promise chain
updateIcon().catch((error) => {
	console.log('Error on initialization:', error);
});
