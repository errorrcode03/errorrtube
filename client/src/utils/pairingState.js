export function getPairingNotice(state, lanUrl = 'http://<host-lan-address>:5000') {
  const notices = {
    checking: {
      title: 'Checking this browser’s access…',
      message: 'Checking the device cookie in this browser before showing the library.',
      busy: true
    },
    claiming: {
      title: 'Pairing this browser…',
      message: 'The host is checking this one-time link. Keep this page open while the browser saves and verifies its private device cookie.',
      busy: true
    },
    paired: {
      title: 'This browser is paired',
      message: 'The browser confirmed its private device cookie with the host.',
      busy: false
    },
    used: {
      title: 'This pairing link was already used',
      message: 'Request a new link from the host and open it in the browser profile you will use for playback. An unused link can be claimed by anyone who receives it.',
      recovery: true
    },
    expired: {
      title: 'This pairing link has expired',
      message: 'Request a new link from the host and open it in the browser profile you will use for playback.',
      recovery: true
    },
    invalid: {
      title: 'This pairing link is invalid',
      message: 'Request a new link from the host and open it in the browser profile you will use for playback.',
      recovery: true
    },
    failed: {
      title: 'Pairing could not be completed',
      message: 'Request a new link from the host and try again in the browser profile you will use for playback.',
      recovery: true
    },
    'server-unreachable': {
      title: 'The host server cannot be reached',
      message: `Check that the host server is running. For home Wi-Fi, connect the phone to a network that can reach the PC and open the PC’s LAN address, such as ${lanUrl}. “localhost” means the phone itself.`
    },
    'tunnel-unavailable': {
      title: 'The remote tunnel is unavailable',
      message: 'The current tunnel address did not reach the host. Start the tunnel and use its latest registered URL; a stopped Quick Tunnel or changed random hostname makes its old link unreachable.'
    },
    unpaired: {
      title: 'Pair this browser to access your private library',
      message: 'Open Stream on Mobile on the host and create a new one-time link for this browser. Claim it in the same browser profile and at the same LAN or tunnel hostname you will use for playback. If it was claimed in the wrong browser, request another link. An unused link can be claimed by anyone who receives it.',
      recovery: true
    }
  };
  return notices[state] || notices.unpaired;
}

export function getPairingCodePreview(pairingLink) {
  const code = pairingLink?.pairCode;
  if (typeof code !== 'string' || !/^[a-f0-9]{32}$/i.test(code)) return '';
  return `Link code …${code.slice(-8)}`;
}
