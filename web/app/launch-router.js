// Routes OS-launched files from manifest file_handlers (launchQueue) to the matching surface:
// .fmsexch -> Exchange account form, .fmsbcast -> Broadcasts import, other files -> Local browser.

function lowerName(file) {
  return typeof file?.name === 'string' ? file.name.trim().toLowerCase() : '';
}

export function classifyLaunchedFiles(files) {
  const exchange = [];
  const broadcasts = [];
  const local = [];
  for (const file of Array.isArray(files) ? files : []) {
    const name = lowerName(file);
    if (name.endsWith('.fmsexch')) exchange.push(file);
    else if (name.endsWith('.fmsbcast')) broadcasts.push(file);
    else if (file) local.push(file);
  }
  return Object.freeze({ exchange, broadcasts, local });
}

export async function routeLaunchedFiles({ files, openExchangeFile, openBroadcastFile, openLocalFiles }) {
  const { exchange, broadcasts, local } = classifyLaunchedFiles(files);
  if (exchange.length > 0) {
    await openExchangeFile?.(exchange[0]);
    return 'exchange';
  }
  if (broadcasts.length > 0) {
    for (const file of broadcasts) await openBroadcastFile?.(file);
    return 'broadcasts';
  }
  if (local.length > 0) {
    await openLocalFiles?.(local);
    return 'local';
  }
  return null;
}
