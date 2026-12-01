// The frame's entry: the new Workshop UI names the frame it hosts this app in
// (`NEXT_UI_FRAME_NAME`), and only there is the new design drawn. The old UI's frame has no name and
// gets the design it had (`app-classic/`), until the new UI is everyone's. Decided once, on load:
// moving between the Workshop UIs reloads the page, and with it this frame.

import { NEXT_UI_FRAME_NAME } from '@gadgets/workshop-shared/feature-flags'
import { startClassicApp } from '../app-classic/main'
import { startApp } from './main'

if (window.name === NEXT_UI_FRAME_NAME) startApp()
else startClassicApp()
