// Actionable plain-language refusal and diagnostic messages for the standalone agent client.
// Never echoes raw untrusted target answer.message or credentials (`REMOTE-CONTROL` rule 13).

const powerVerbPattern = /^device (lock|screen-off|sleep|hibernate|restart|shutdown)$/;

function labelOf(deviceName, fallback = 'that device') {
  const clean = typeof deviceName === 'string' ? deviceName.trim() : '';
  return clean || fallback;
}

export function actionableRefusal({
  reason = '',
  verb = '',
  deviceName = '',
  query = '',
  matches = [],
  source = '',
  status = '',
  context = '',
  expectedFp = '',
  actualFp = '',
  existingHost = '',
  existingLogin = '',
} = {}) {
  const target = labelOf(deviceName);
  const cleanVerb = typeof verb === 'string' ? verb.trim() : '';

  switch (reason) {
    case 'not-enrolled':
      return 'Not connected to an account. Connect once with a pairing code from Share Manager: fms-agent enroll --connection-string <str> --pairing-code --stdin-secret';

    case 'device-revoked':
      return 'This agent was removed from the account. Run fms-agent enroll with a new pairing code to connect again.';

    case 'bad-credentials':
      if (context === 'enroll') {
        return 'The login or pairing code/password was rejected. Check the login and generate a fresh pairing code in Share Manager.';
      }
      return 'Stored agent credentials were rejected. Run fms-agent enroll with a new pairing code to connect again.';

    case 'signed-out':
      return 'The account password changed, so this agent was signed out. Run fms-agent enroll to connect again.';

    case 'already-enrolled':
      return `This computer is already connected to ${existingLogin || 'another account'}@${existingHost || 'another server'}. Run fms-agent forget first, or pass --replace.`;

    case 'ambiguous-device': {
      const list = Array.isArray(matches)
        ? matches.map((m) => `${m.deviceName} (${m.program || 'unknown'}, ${m.presence || 'unknown'}, id=${m.deviceId})`).join('; ')
        : '';
      return `Device name "${query}" matches more than one device: ${list}. Use the full name or device ID.`;
    }

    case 'device-not-found':
      return `No device matching "${query}" was found in this account. Run fms-agent devices to see available names.`;

    case 'unsupported':
      if (deviceName) {
        return `${target} does not accept commands. Turn on remote commands in its settings or update the program there.`;
      }
      return 'The exchange server does not support remote commands.';

    case 'not-permitted':
      if (source === 'server') {
        return 'Guest accounts cannot send remote commands. Connect with an "own device or family" account.';
      }
      if (cleanVerb === 'device screenshot') {
        return `This agent is not allowed to take pictures on ${target}. Allow screen capture (reads-user-data) for this agent in External control settings on ${target}.`;
      }
      if (cleanVerb === 'device exec') {
        return `This agent is not allowed to run console commands on ${target}. Allow console commands (runs-code) for this agent in External control settings on ${target}.`;
      }
      if (cleanVerb.startsWith('schedule ')) {
        return `This agent is not allowed to use schedules on ${target}. Allow schedule commands for this agent in External control settings on ${target}.`;
      }
      if (cleanVerb.startsWith('share ') || cleanVerb === 'resource list') {
        return `This agent is not allowed to access shared folders on ${target}. Allow sharing commands for this agent in External control settings on ${target}.`;
      }
      if (powerVerbPattern.test(cleanVerb)) {
        return `This agent is not allowed to change power state on ${target}. Allow power actions (device-power) for this agent in External control settings on ${target}.`;
      }
      if (!cleanVerb || cleanVerb === 'commands') {
        return `${target} does not accept commands from this agent. Turn on listening and allow this agent in External control settings on ${target}.`;
      }
      return `This agent is not allowed to run "${cleanVerb}" on ${target}. Turn on listening and allow this class for this agent in External control settings on ${target}.`;

    case 'unavailable':
      if (deviceName) {
        return `${target} is offline or unreachable right now. Make sure the program is running and online there.`;
      }
      return 'The target device or exchange server is unavailable right now.';

    case 'declined':
      return `${target} declined "${cleanVerb || 'the command'}". Approve the request on ${target} when prompted.`;

    case 'timeout':
      return `${target} did not answer in time. If it is waiting for confirmation, approve it on ${target}.`;

    case 'expired':
      return `The command expired before ${target} ran it. Check the clock on both devices and try again.`;

    case 'unknown-verb':
      return `${target} does not know the command "${cleanVerb}". Run fms-agent commands "${target}" to see what it accepts.`;

    case 'bad-argument':
      if (cleanVerb) {
        return `Invalid arguments for "${cleanVerb}" on ${target}. Run fms-agent commands "${target}" to check its options.`;
      }
      return 'Invalid or missing arguments. Run fms-agent --help to see usage.';

    case 'e2e-missing':
      return `${target} cannot receive sealed commands yet (missing encryption key).`;

    case 'key-changed':
      return `The encryption key of ${target} changed. Remove it from the account and add it again before sending commands.`;

    case 'sealed-failed':
      return `Could not open the sealed answer from ${target}. Try again, or re-add the device if its key changed.`;

    case 'busy':
      return 'Another fms-agent session is currently using this vault. Retry in a moment.';

    case 'not-safe-for-all':
      return `Command "${cleanVerb}" cannot be sent to all devices at once. Only harmless read-only commands (status, version, device status, exchange status, broadcast list, device volume-get, commands) may use --all.`;

    case 'power-cancelled':
      return `The pending power action on ${target} was cancelled.`;

    case 'no-reply':
      return `No answer was chosen on ${target} before the question timed out.`;

    case 'ask-withdrawn':
      return `The pending question on ${target} was withdrawn.`;

    case 'unreachable':
      return 'Cannot reach the exchange server. Check the network and make sure the server is running.';

    case 'unanswered':
      return 'The exchange server did not answer. Check that the server is running and reachable.';

    case 'tls-failed':
      return 'Could not establish a protected TLS connection to the exchange server.';

    case 'certificate-not-named':
      return `The server certificate does not match the connection string (expected ${expectedFp || 'none'}, got ${actualFp || 'none'}).`;

    case 'certificate-changed':
      return `The exchange server certificate changed (expected ${expectedFp || 'none'}, got ${actualFp || 'none'}).`;

    case 'rate-limited':
      return 'Too many attempts in a row. Wait a moment and try again.';

    case 'missing-credentials':
      return 'Connection details are incomplete. Provide --connection-string (or --host and --login) and --secret-file or --stdin-secret.';

    default:
      return `${deviceName ? `${target}: ` : ''}${status || 'refused'} (${reason || 'unknown'}).`;
  }
}
