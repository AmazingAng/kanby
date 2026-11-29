# Delivery verification and acceptance

| Scenario                                                      | Expected result                                                                                                                                                                                            |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A checklist item has a verifier                               | A human, Agent, or verified CI event completes only its own kind of item. Typed checks retain their evidence and provenance. Earlier checklist items keep their existing behavior.                         |
| An Agent or GitHub submits a delivery                         | Every Agent and CI criterion is checked on the current version. Human criteria may be open. The card stays in building and the reviewer can check items individually.                                      |
| A reviewer checks some items and approves early               | The checked items remain recorded and approval fails until every item passes. During review, human items use the designated reviewer or project owner.                                                     |
| Delivery evidence or the verifiable commit changes            | Approval compares the submitted snapshot. A CI result applies to the named workflow and an exact head of a linked PR. Changing that head removes its old result.                                           |
| A writer changes the typed contract while the card is pending | The writer must return the delivery for changes before changing the text, verifier, or required workflow of a typed item.                                                                                  |
| A report includes a human approval                            | Verified delivery-to-acceptance samples measure time from that submission to approval. Missing historical evidence stays outside the sample. Existing completion rates and cycle times keep their meaning. |

The phase uses the existing GitHub webhook, task checklist, Web and mini
review surfaces, and CLI. The new verifier and proof fields are additive, and
existing checked criteria retain their values. No dependency is needed.
