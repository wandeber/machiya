---
name: agent-sprite
description: Design, generate, validate, and apply animated characters for saved agents in Machiya Office. Use for an Office character, a 4 × 6 or 4 × 4 PNG sprite sheet, or an artist brief.
---

# Machiya Office characters

Resolve the saved agent with `agent_definition_get`, passing the requested name or ID. Use its returned `definition_id` for the appearance. Use `agent_definition_list` to resolve a name that was unavailable or ambiguous. A running worker has a separate ID.

If the user picks the included robot or corgi, apply that preset directly. If they supply a PNG, inspect the sheet against the format below. For a new character, use the available image generation capability and provide the complete frame order, the character's design, and the alignment constraints. Use [the corgi brief](references/corgi.txt) as a worked example. For a designer handoff, write a character-specific brief using the same frame order and deliverable requirements.

## Sprite sheet

Deliver one transparent 8-bit RGBA PNG, 128–2048 pixels per side and at most 2 MiB. Use four columns and six rows of square cells for a new character, for example 1024 × 1536 with 256 × 256 cells. A square 4 × 4 sheet still works and uses the first four rows below. Use whole pixels for cell dimensions when assembling the file. The browser uploader can resize either aspect ratio to fit the limits while retaining the grid.

| Row | Columns 1 and 2 | Columns 3 and 4 |
| --- | --- | --- |
| 1 | Working, alternate which hand or paw taps | Waiting, lift the gaze, then glance aside |
| 2 | Queued, plant the feet and shift weight | Completed, raise the arms or paws in celebration |
| 3 | Stopped, settle and relax | Failed, show concern through the face and posture |
| 4 | Unknown, look around for a signal | Idle, sit or curl up on the sofa with a small movement between frames |

| Extended row | Column 1 | Column 2 | Column 3 | Column 4 |
| --- | --- | --- | --- | --- |
| 5 · Walking | Right-facing stride, near foot forward | Passing pose, near leg bears weight | Right-facing stride, far foot forward | Passing pose, far leg bears weight |
| 6 · Coffee | Hold a steaming mug low, face visible | Bend the elbow, lift the mug halfway | Touch the rim to the lips or muzzle, tilt and sip | Lower the mug to the starting height, settle and let steam rise |

The first four rows contain two separate two-frame loops per row. Draw both hands or paws in the working pair. The raised hand should lift visibly as the other touches the keys, and their roles should switch in the second cell. Keep a keyboard or other work prop small enough for both hands and the face to stay readable. The queued pair should show the upright full body with no props. Office uses it for standing and as the basis for walking and drinking on legacy sheets, including an animated mug held by an overlaid hand or paw.

During a conversation, Office holds row 5, column 2 and mirrors it to face the other character. Give this passing pose a level, attentive gaze to the right and a balanced silhouette. On a 4 × 4 sheet, use row 1, column 3 for the same rightward gaze.

The idle pair should fit on a sofa cushion. Keep a seated character's hips near 70% of the cell height or draw a curled-up pet with its paws resting there. Leave out the furniture. Office draws the sofa and supplies a cup while walking to or from the coffee machine. Keep the walking frames empty-handed so a character can also stroll without carrying anything.

In row 5, alternate the feet and counter-swing the arms. For a four-legged character, alternate the diagonal pairs. Keep all four poses facing right so Office can mirror them, with the supporting foot anchored and the swinging foot visibly clear of the floor. In row 6, keep the same mug, grip, and supporting feet across all four frames. Draw the fingers or paw wrapped around the handle, leave a gap between rim and face in the halfway pose, then make contact at the sip while keeping the eyes visible. Steam should rise from the open mug before and after the sip. Draw the halfway pose so it works for both the lift and return. Office plays the coffee row at the coffee counter in the order 1, 2, 3, 2, 4, 1, holding on the sip and the relaxed pose.

Use a fixed camera, scale, and ground line across the sheet. Align the hips and feet with the center of the cell and keep the planted foot around 85–90% of the cell height in the standing, walking, and coffee poses. Allow breathing room around ears, feet, and props. Keep transparent gutters around all cells and omit labels, borders, scenery, and cast shadows. Use distinct silhouettes and broad color clusters that read at 40–64 pixels. The first frame in each pair or row also serves as its reduced-motion pose.

Office draws the active Goal reticle at runtime. The built-in robots use it as
their expression. PNG characters get a small reticle next to the head so it
works with existing artwork and different eye positions. Keep the upper corner
clear and leave this indicator out of the artwork. Office also layers the
live voice headset and microphone over the character. Keep both accessories
out of the source frames so they can be shown independently.

Before applying, inspect every cell individually and play the loops at 40–64 pixels, including mirrored walking and sipping. Check the exact row order, clear hands and feet, clean alpha, planted feet without a jump between states, a mug that stays in the grip, and a rim that visibly meets the face. Check that the first pose works by itself with reduced motion. Verify actual PNG dimensions, color type, and file size.

## Apply and verify

Apply an appearance when the user requests it. For a generation or artist brief alone, deliver the asset or brief and the intended target if specified.

Resolve the directory for the installed `agent-office` skill and use its local script. From the Machiya repository, the equivalent directory is `skills/agent-office`.

```bash
node "$AGENT_OFFICE_SKILL_DIR/scripts/office.mjs" appearance "$DEFINITION_ID" "$PNG_PATH"
```

Use `corgi` instead of the PNG path to select the included corgi. Use `robot` to restore the default. The script uses the local Machiya server and returns the target `definitionId` and `updated: true` on success.

In the browser console, open the agent in Settings → Agents and use **Office character** to choose a preset or upload the PNG. Confirm the result in that setting and in Office when the browser is available. If visual verification is unavailable, report the saved result from the command and provide the PNG path for a custom character.
