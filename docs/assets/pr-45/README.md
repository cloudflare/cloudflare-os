# Home background layouts — PR #45

Real browser captures from `95603b537f0ff1f908d424781e855dc994134f28` using the local application and a disposable account, without an AI model or external service connections. Chromium 159, device scale factor 1; desktop 1440 × 1000 and mobile 390 × 844. The image is a local PNG fixture uploaded through the background picker.

The hex texture covers the full home background. **Show content panel** independently controls the solid surface around the heading, composer, and suggestions; the composer always retains its own input surface. Mesh defaults to integrated, while colors/images default to a panel. Explicit choices persist in this browser and carry across color/image selection. Restore default resets to integrated mesh.

The mobile control remains below the content and expands in page flow. The helper filename collision is fixed in source; these captures require no local workaround.

Validation: six focused tests passed, `pnpm lint` passed (including workspace builds), and the final frontend build passed. Browser checks exercised all six combinations, defaults, reload persistence, preservation of an explicit override across a background change, and mobile panel bounds. Earlier images in this directory document prior revisions; the `layouts/` gallery below is current.

## Desktop

| Background | Integrated | Panel |
| --- | --- | --- |
| Mesh | ![mesh integrated](layouts/desktop-mesh-integrated.png) | ![mesh panel](layouts/desktop-mesh-panel.png) |
| Color | ![color integrated](layouts/desktop-color-integrated.png) | ![color panel](layouts/desktop-color-panel.png) |
| Image | ![image integrated](layouts/desktop-image-integrated.png) | ![image panel](layouts/desktop-image-panel.png) |

## Mobile

| Background | Integrated | Panel |
| --- | --- | --- |
| Mesh | ![mesh integrated](layouts/mobile-mesh-integrated.png) | ![mesh panel](layouts/mobile-mesh-panel.png) |
| Color | ![color integrated](layouts/mobile-color-integrated.png) | ![color panel](layouts/mobile-color-panel.png) |
| Image | ![image integrated](layouts/mobile-image-integrated.png) | ![image panel](layouts/mobile-image-panel.png) |

## Dark mesh

| Integrated | Panel |
| --- | --- |
| ![Dark integrated](layouts/desktop-mesh-integrated-dark.png) | ![Dark panel](layouts/desktop-mesh-panel-dark.png) |

## Controls

| Desktop | Mobile |
| --- | --- |
| ![Desktop controls](layouts/desktop-controls.png) | ![Mobile controls](layouts/mobile-controls.png) |
