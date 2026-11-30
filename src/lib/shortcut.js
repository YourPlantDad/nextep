// The line the popup shows after an episode was recorded.
export function recordedSentence(count, completed) {
  return `Recorded episode ${count}.${completed ? " Completed." : ""}`;
}

// One plain sentence for what pressing the shortcut came to. The result is {code, ...}:
// episode is the page's episode, count is what the list was set to, total is the anime's
// episode count and message is the text of an error.
export function shortcutSentence(result) {
  const { code, count, completed, episode, total, message } = result ?? {};
  switch (code) {
    case "recorded":
      return recordedSentence(count, completed);
    case "signed-out":
      return "You're not signed in.";
    case "untracked":
      return "This page isn't one NextEp tracks.";
    case "no-episode":
      return "No episode number was found on this page.";
    case "needs-confirm":
      return "Pick the right anime first.";
    case "not-ahead":
      return `Your list is already at episode ${episode} or further.`;
    case "on-hold":
      return "This anime is on hold or dropped. Pick it back up in the popup first.";
    case "exceeds-total":
      return total > 0
        ? `Episode ${episode} is higher than this anime's ${total} episodes.`
        : `Episode ${episode} is higher than this anime's total.`;
    default:
      return message ? `Something went wrong: ${message}` : "Something went wrong.";
  }
}
