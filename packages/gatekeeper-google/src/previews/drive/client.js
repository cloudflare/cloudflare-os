// The preview of a file reached through Google Drive (GoogleDriveGatekeeperImpl.getGadgetUi()):
// gadget-format client code that runs in the gadget UI frame, whose page starts it with
// main(gadget, host). There `gadget` is the session of the Drive connection, and the file to draw
// is the one the host sends this to (GadgetHost.onNavigate()): the anchor is the name an edit
// gave its file (ActionDescription.location), then, after a space, a spot in that file as its
// kind of preview names one.
//
// A connection has one set of files, and UI code cannot import() a module once it knows which it
// needs. So the gatekeeper returns this with the previews of all three kinds of file beside it,
// each under its kind's name. This opens the file as a gadget bound to the connection would, by
// the session's own methods, and starts the preview of its kind on the file's session alone. A
// preview builds nothing until it is started, so the other two stand by.

import docs from './docs.js';
import sheets from './sheets.js';
import slides from './slides.js';
import { fitLabel, seen, showError, status } from './ui/chrome.js';

const PREVIEWS = { docs, sheets, slides };
// The method of a Drive session that opens a file of each kind.
const OPENERS = { docs: 'openGoogleDoc', sheets: 'openGoogleSheet', slides: 'openGoogleSlides' };
// The name an edit gives its file (drivePreviewId() in drive-editors.ts): its kind, the folders
// between the connected one and the file, and the file.
const NAME = /^(docs|sheets|slides):((?:[\w-]+\/)*)([\w-]+)$/;
// What a file of each kind is called when its name could not be read.
const NOUNS = { docs: 'Document', sheets: 'Spreadsheet', slides: 'Presentation' };
// The longest anchor and label a host takes (MAX_FOCUS_ANCHOR_LENGTH, MAX_FOCUS_LABEL_LENGTH).
const LONGEST_ANCHOR = 256;
const LONGEST_LABEL = 120;

async function main(session, host) {
  // The file drawn, by the name it was opened by, from when its opening starts, that opening,
  // what sends its preview to a spot in it, and the spot in it the host last sent this to.
  let drawn;
  let opening;
  let goTo;
  let wanted;

  // Starts the preview of the file `item` names, as that file's own connection would: on the
  // file's session, with a host that hears of spots in the file and names them from the
  // connection. False when the file or the `spot` in it is not there.
  async function open(item, spot) {
    const [, kind, way = '', fileId] = NAME.exec(item) ?? [];
    drawn = item;
    // A file that could not be opened, or whose preview could not be started, is opened again
    // when asked for again, at the spot last asked for. It may well still be there, with the
    // spot in it.
    const fail = error => {
      drawn = goTo = undefined;
      showError(error, 'file', () => { opening = open(item, wanted); });
      return !!kind;
    };
    // A folder opens only what is directly in it, so the way in is walked, in one round trip:
    // each call is made on the promise of the one before. The file's session stands by itself,
    // so the folders are let go once it is open.
    const folders = [];
    let folder = session;
    for (const id of way.split('/').filter(Boolean)) folders.push(folder = folder.openFolder(id));
    let file;
    let name;
    // The file's preview draws nothing until the file is open.
    status('Opening file…');
    try {
      if (!kind) throw new Error('This Google Drive connection has no preview by that name.');
      // The file's name, by which its spots are labelled, is asked in the same round trip.
      [file, name] = await Promise.all([
        folder[OPENERS[kind]](fileId),
        folder.getEntry(fileId).then(entry => entry.name, () => NOUNS[kind]),
      ]);
    } catch (error) {
      return fail(error);
    } finally {
      status('');
      for (const opened of folders) opened[Symbol.dispose]();
    }
    // Where the reader is, named from the connection: the file, then the spot in it. A spot too
    // deep to name is left at its file. A long name is cut short before a spot, and shorter still
    // before a long spot, which the agent finds by its label. A spot's label too long even so is
    // cut before its last step, the cell or range picked, which tells one spot from another.
    const title = seen(name);
    const labelOf = spot => {
      const room = Math.max(Math.min(40, LONGEST_LABEL - ' › '.length - spot.length), 1);
      const whole = `${fitLabel(title, room)} › ${spot}`;
      const last = whole.lastIndexOf(' › ');
      const most = LONGEST_LABEL - (whole.length - last);
      return most > 0 ? `${fitLabel(whole.slice(0, last), most)}${whole.slice(last)}` : fitLabel(whole);
    };
    const say = focus => {
      const anchor = focus ? `${item} ${focus.anchor}` : item;
      host.reportFocus(focus && anchor.length <= LONGEST_ANCHOR
        ? { ...focus, anchor, label: labelOf(focus.label) }
        : { anchor: item, label: fitLabel(title) })?.[Symbol.dispose]?.();
    };
    let said = false;
    let found = true;
    try {
      await PREVIEWS[kind].main(file, {
        reportFocus(focus) {
          said = true;
          say(focus);
        },
        async onNavigate(navigate) {
          goTo = navigate;
          if (spot !== undefined) found = await navigate(spot) !== false;
        },
      });
    } catch (error) {
      // The file's session is let go with the preview that failed: a retry opens the file afresh.
      file[Symbol.dispose]();
      return fail(error);
    }
    // The file itself, until its preview says where in it the reader is: but not over a spot the
    // preview is still to be drawn at, which the host keeps until then.
    if (!said && (spot === undefined || !found)) say(null);
    return found;
  }

  // The anchor may come from anywhere, so it only chooses what to draw: the session opens no
  // file that is not one of this connection's.
  let named = false;
  await host.onNavigate(async anchor => {
    named = true;
    const space = anchor.indexOf(' ');
    const item = space < 0 ? anchor : anchor.slice(0, space);
    const spot = space < 0 ? undefined : anchor.slice(space + 1);
    // A frame draws one file, whose preview is built into its page: the Workshop gives each file
    // a frame of its own.
    if (drawn !== undefined && item !== drawn) return false;
    wanted = spot;
    if (drawn === undefined) return opening = open(item, spot);
    // Sent to it again while it is being opened, the file is opened once, and then gone to: one
    // that could not be opened is no more gone than the first send found it.
    const opened = await opening;
    return goTo ? spot === undefined || goTo(spot) : opened;
  });
  if (!named) showError(new Error('No file was named to preview.'), 'file', () => main(session, host));
}

export default { main };
