---------------------- MODULE DinkusCommerceInvariants ----------------------
EXTENDS Naturals, FiniteSets

\* Two carts compete for one external stock unit. A price of zero models
\* a full discount. Provider events have stable IDs within each cart.
CONSTANT BrokenRetry
Carts == {"a", "b"}
Refunds == {"refund1", "refund2", "refund3"}
Events == Refunds \cup {"capture", "void"}
VARIABLES cart, stock, debits, credits
vars == <<cart, stock, debits, credits>>

Init ==
  /\ stock = 1
  /\ debits = 0 /\ credits = 0
  /\ \E price \in [Carts -> {0, 2}] :
       cart = [c \in Carts |->
         [phase |-> "draft", price |-> price[c], sessions |-> 0, orders |-> 0,
          captured |-> 0, refunded |-> 0, seen |-> {}]]

Submit(c) ==
  /\ cart[c].phase = "draft" /\ stock > 0
  /\ stock' = stock - 1
  /\ cart' = IF cart[c].price = 0
             THEN [cart EXCEPT ![c].phase = "paid", ![c].orders = @ + 1]
             ELSE [cart EXCEPT ![c].phase = "submitted", ![c].sessions = @ + 1]
  /\ UNCHANGED <<debits, credits>>

\* A retry (including a pending free sibling) cannot create another order.
\* The negative control reopens a session after a confirmed payment.
Retry(c) ==
  /\ cart[c].phase \in {"submitted", "paid"}
  /\ cart' = IF BrokenRetry /\ cart[c].phase = "paid" /\ cart[c].price > 0
             THEN [cart EXCEPT ![c].sessions = @ + 1]
             ELSE cart
  /\ UNCHANGED <<stock, debits, credits>>

Capture(c) ==
  LET price == cart[c].price
      pending == Cardinality(cart[c].seen \cap Refunds)
  IN /\ cart[c].phase = "submitted"
     /\ cart' = [cart EXCEPT ![c].phase = "paid", ![c].captured = price,
                   ![c].refunded = pending, ![c].orders = @ + 1,
                   ![c].seen = @ \cup {"capture"}]
     /\ debits' = debits + price + pending
     /\ credits' = credits + price + pending
     /\ UNCHANGED stock

\* A one-cent refund before capture is staged, not posted.
Refund(c, id) ==
  LET posted == IF cart[c].phase = "paid" THEN 1 ELSE 0
  IN /\ cart[c].phase \in {"submitted", "paid"}
     /\ Cardinality(cart[c].seen \cap Refunds) < cart[c].price
     /\ cart' = [cart EXCEPT ![c].seen = @ \cup {id}, ![c].refunded = @ + posted]
     /\ debits' = debits + posted
     /\ credits' = credits + posted
     /\ UNCHANGED stock

Void(c) ==
  /\ cart[c].phase = "submitted"
  /\ stock' = stock + 1
  /\ cart' = [cart EXCEPT ![c].phase = "void", ![c].seen = @ \cup {"void"}]
  /\ UNCHANGED <<debits, credits>>

Deliver(c, id) ==
  IF id \in cart[c].seen THEN UNCHANGED vars
  ELSE CASE id = "capture" -> Capture(c)
         [] id = "void" -> Void(c)
         [] OTHER -> Refund(c, id)

Next == \E c \in Carts : Submit(c) \/ Retry(c) \/ (\E id \in Events : Deliver(c, id))
Spec == Init /\ [][Next]_vars

PaidCartBlocksRetrySession ==
  \A c \in Carts : cart[c].sessions <= (IF cart[c].price = 0 THEN 0 ELSE 1)

InventoryNonNegative ==
  /\ stock \in 0..1
  /\ stock + Cardinality({c \in Carts : cart[c].phase \in {"submitted", "paid"}}) = 1

WebhookReplayIdempotency ==
  \A c \in Carts :
    LET a == cart[c]
    IN /\ a.orders = (IF a.phase = "paid" THEN 1 ELSE 0)
       /\ a.captured = (IF "capture" \in a.seen THEN a.price ELSE 0)
       /\ a.refunded = (IF "capture" \in a.seen THEN Cardinality(a.seen \cap Refunds) ELSE 0)
       /\ a.refunded <= a.captured

Posted(c) == cart[c].captured + cart[c].refunded
BalancedDoubleEntryLedger == debits = credits /\ credits = Posted("a") + Posted("b")
=============================================================================
