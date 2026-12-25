---
version: 1
slug: "public-index-html"
primary_target: "public/index.html"
related_targets: []
---

# Surface: verification console (`/`)

Mode: Operate. Audience: the developer and hiring reviewers, often screen-shared in a walkthrough. Task: create test actors, take orders from placement to delivery, watch dispatch and live tracking, check payments, support answers and the integrity report. Constraint: one static file, no build step, Leaflet + OSM from CDN.

## Direction contract

THESIS: Every order is a transit line, PLACED to DELIVERED as stations, each segment coloured by who owns that step (customer cobalt, kitchen saffron, rider green), with interchange rings where ownership hands off. Refuses the default dev console of grey panels, JSON dumps and one accent.

OWN-WORLD: Cool enamel-white ground, navy ink, porcelain panels separated by 1px rules. Three role line inks plus crimson reserved for errors. Humanist system sans with tabular figures, small fixed-size station labels. Lines bend at 90 degrees only, and stations are rings, filled when reached.

STORY: The reviewer sees which actor holds each order, drives it station by station, and sees evidence (offers, 409s, ETA, invariants) beside each action.

FIRST VIEWPORT: Top bar with the product name, connection status and the integrity pill. A left column with setup, then one panel per role (customer, restaurant, rider) with standard buttons. Centre: the selected order's metro line across the top, with the live map below it. Right: the event log. The primary action is the next-station button on the active role panel.

FORM: Metro line, position 4 of 7; seed:886b31110938f0c7. Raises: Cancel isolated from other actions (from the dev console); state shown by ring shape and label, not hue alone (from the emission-line rail); rider dots sized by load (from the star atlas).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
