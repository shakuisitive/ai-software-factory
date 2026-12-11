# Cadence

An online course platform where learners buy courses and instructors publish them.

## Language

### Buying and refunds

**Purchase**:
One learner's paid access to one course.
_Avoid_: Order, account

**Refund request**:
A learner's ask, made from the course page, to get their money back for a **Purchase**.
_Avoid_: Chargeback, Reversal, Cancellation, cancel my purchase

**Pending refund request**:
A **Refund request** no admin has resolved yet. The course is locked for the learner while it is pending.

**Approved refund**:
A **Refund request** an admin accepted. The learner gets the **Refunded amount** back and loses access to the course for good: their enrollment becomes a **Revoked enrollment**.

**Revoked enrollment**:
An enrollment that no longer gives access to the course because its **Refund request** was approved. It is kept as history, not removed.
_Avoid_: Deleted enrollment, unenrolled

**Declined refund**:
A **Refund request** an admin turned down, with a **Decline reason**. The learner keeps the course, and that **Purchase** can never get another **Refund request**.
_Avoid_: Rejected, denied

**Decline reason**:
The admin's explanation to the learner of why their **Refund request** was declined.
_Avoid_: Reason (on its own, that is the learner's own words in the **Refund request**)

**Withdrawn refund request**:
A **Pending refund request** the learner took back themselves before an admin resolved it. The course unlocks again. A learner can withdraw only once per **Purchase**: their second **Refund request** is final and cannot be withdrawn.
_Avoid_: Cancelled refund

**Refunded amount**:
What a learner gets back when their **Refund request** is approved: exactly what they paid for the **Purchase**, after any regional discount, never the course's list price.
_Avoid_: Refund price, list-price refund

**Seat code**:
One seat on a team **Purchase**, shared as a code a teammate claims to enroll. Seat codes can't be claimed while their **Purchase** has a **Pending refund request**; an **Approved refund** cancels every unclaimed one. Stored as a row in the `coupons` table.
_Avoid_: Coupon (outside the code)

**Chargeback**:
A payment dispute the cardholder raises with their bank, not with Cadence. Not the same as a **Refund request**.
