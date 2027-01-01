"""Disposable guest. Only bytes cross the request boundary; fault cuts are fixture-only."""

import json
import re
from copy import deepcopy
from hashlib import sha256


class Refusal(Exception):
    pass


def require(condition, reason="invalid-request"):
    if not condition:
        raise Refusal(reason)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    require(all(type(v) in (int, str, bool, dict, type(None)) for v in obj.values()))
    return obj


def same(a, b):
    # Python equality would accept true for generation 1.
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def header(doc):
    require(type(doc) is dict and type(doc.get("v")) is int and doc["v"] == 1)
    require(type(doc.get("op")) is str and type(doc.get("requestId")) is str)
    require(re.fullmatch("[a-z][a-z0-9-]{0,31}", doc["requestId"]))


class Guest:
    def __init__(self, scope, releases, witness, *, worker="live", unfinished=False):
        # Trusted fixture inputs, independent of any request. First record is installed.
        self.records = deepcopy(releases)
        self.installed = {r["artifactId"]: data for r, data in releases}
        self.witness = witness
        self.cut = None
        self.worker = worker
        self.receipts = {}
        self.pending = None
        self.state = dict(
            scope=deepcopy(scope), selected=self.records[0][0], retained=None,
            rollbackEnabled=False, selection=1, admission=1, closedBy=None,
            unfinished=unfinished, pending=None,
            authority=dict(coordinatorId="resident-7", authorityRef="session-7",
                           epoch=7, version=11, status="active"),
        )

    def __call__(self, raw):
        reply = {"v": 1, "replyTo": None}
        try:
            require(len(raw) <= 4096, "oversize-request")
            reply["replyTo"] = sha256(raw).hexdigest()
            try:
                request = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
            except (ValueError, RecursionError):
                raise Refusal("invalid-request") from None
            mode, receipt = self._handle(request)
            reply.update(mode=mode, receipt=receipt, current=dict(self.state, worker=self.worker),
                         selectedBytes="verified" if mode in ("observed", "committed") else "unchecked")
        except Refusal as exc:
            reply["error"] = exc.args[0]
        data = json.dumps(reply, separators=(",", ":")).encode()
        if len(data) > 4096:
            raise ConnectionError
        return data

    def _verify(self, release):
        for record, data in self.records:
            if release == record:
                require(self.installed.get(record["artifactId"]) == data, "changed-bytes")
                return
        raise Refusal("wrong-artifact")

    def _handle(self, request):
        header(request)
        state = self.state
        reading = request["op"] == "inspect"
        if reading:
            require(request.get("scope") == state["scope"], "wrong-scope")
            base = {"v", "op", "requestId", "scope"}
            if set(request) == base | {"selected"}:
                require(request["selected"] == state["selected"], "wrong-selection")
                self._verify(state["selected"])
                return "observed", None
            require(set(request) == base | {"lookup"})
            request = request["lookup"]
            header(request)

        op, key = request["op"], request["requestId"]
        extra = {"takeover": {"confirm", "coordinatorId"}, "drain": {"direction", "target"},
                 "update": {"target"}, "rollback": {"target"}}
        require(op in extra and set(request) == {"v", "op", "requestId", "inspection"} | extra[op])
        seen = request["inspection"]
        require(type(seen) is dict and type(seen.get("authority")) is dict)
        require(seen.get("scope") == state["scope"], "wrong-scope")

        # History belongs to this installation even if selected bytes have drifted.
        if key in self.receipts:
            receipt = self.receipts[key]
            require(same(request, receipt["request"]), "request-conflict")
            return ("readback" if reading else "replay"), receipt
        if self.pending and key == self.pending["requestId"]:
            require(same(request, self.pending), "request-conflict")
            raise Refusal("interrupted-takeover" if op == "takeover" else "interrupted-switch")
        require(not reading, "unresolved")
        require(not self.pending, "transition-pending")
        self._verify(state["selected"])
        require(seen.get("selected") == state["selected"], "wrong-selection")
        require(seen["authority"].get("epoch") == state["authority"]["epoch"], "stale-epoch")
        require(same(seen, dict(state, worker=self.worker)), "stale-inspection")

        outcome = self._apply(request)
        receipt = dict(request=request, outcome=outcome, epoch=state["authority"]["epoch"],
                       selection=state["selection"])
        self.receipts[key] = receipt
        self.pending = state["pending"] = None
        self.witness(outcome)
        if self.cut == "committed":
            raise ConnectionError
        return "committed", receipt

    def _interruptible(self, request, phase):
        self.pending = request
        self.state["pending"] = dict(requestId=request["requestId"], phase=phase)
        self.witness(phase)
        if self.cut == phase:
            raise ConnectionError

    def _apply(self, request):
        op, state = request["op"], self.state
        authority = state["authority"]
        if op == "takeover":
            require(request["confirm"] is True, "unconfirmed")
            successor = request["coordinatorId"]
            require(type(successor) is str and re.fullmatch("recovery-[a-z0-9]{1,23}", successor))
            require(all(r["request"].get("coordinatorId") != successor
                        for r in self.receipts.values()), "reused-session")
            require(self.worker == "stopped", "live-or-unknown-owner")
            require(authority["status"] == "active", "not-active")
            require(state["closedBy"] is None, "admission-closed")
            self._acquire(successor)
            self._interruptible(request, "taken")
            self._release()
            return "released"

        target = request["target"]
        self._verify(target)
        require(target != state["selected"], "same-release")
        direction = request.get("direction", op)
        require(direction in ("update", "rollback"))
        if direction == "rollback":
            require(state["rollbackEnabled"] and target == state["retained"], "not-retained")
        if op == "drain":
            require(self.worker == "live" and authority["status"] == "active"
                    and state["closedBy"] is None, "not-serving")
            state.update(admission=state["admission"] + 1, closedBy=request["requestId"])
            if not state["unfinished"]:
                self._release()
            return "paused"

        drain = self.receipts.get(state["closedBy"])
        require(drain and drain["request"]["direction"] == op
                and drain["request"]["target"] == target, "wrong-drain")
        source = drain["request"]["inspection"]
        require(source["selected"] == state["selected"] and drain["selection"] == state["selection"]
                and source["admission"] + 1 == state["admission"]
                and drain["epoch"] == authority["epoch"]
                and source["authority"]["authorityRef"] == authority["authorityRef"], "wrong-drain")
        require(not state["unfinished"], "unfinished")
        require(self.worker == "stopped", "live-or-unknown-owner")
        require(authority["status"] == "released", "authority-held")
        self._interruptible(request, "staged")
        state.update(selected=target, retained=state["selected"],
                     selection=state["selection"] + 1, rollbackEnabled=False)
        self._interruptible(request, "selected")
        state.update(admission=state["admission"] + 1, closedBy=None, rollbackEnabled=op == "update")
        self._activate()
        return "updated" if op == "update" else "rolled-back"

    def _acquire(self, owner):
        auth = self.state["authority"]
        epoch = auth["epoch"] + 1
        auth.update(coordinatorId=owner, authorityRef=f"session-{epoch}", epoch=epoch,
                    version=auth["version"] + 1, status="active")

    def _release(self):
        auth = self.state["authority"]
        auth.update(status="released", version=auth["version"] + 1)
        self.worker = "stopped"

    def _activate(self):
        self._acquire(f'resident-{self.state["authority"]["epoch"] + 1}')
        self.worker = "live"

    # Guest-local fixture events, never controller operations.
    def finish_work(self, pause):
        require(not self.pending, "transition-pending")
        drain = self.receipts.get(self.state["closedBy"])
        require(drain and drain["outcome"] == "paused" and same(pause, drain["request"]), "wrong-drain")
        source = drain["request"]["inspection"]
        # Only the close may have changed since this busy owner accepted the drain.
        expected = dict(source, closedBy=pause["requestId"], admission=source["admission"] + 1)
        require(self.worker == "live" and self.state["unfinished"]
                and same(expected, dict(self.state, worker=self.worker)), "not-draining")
        self._verify(self.state["selected"])
        self.state["unfinished"] = False
        self.witness("finished")
        if self.cut == "finished":
            self.worker = "stopped"
            raise ConnectionError
        self._release()

    def start_resident(self):
        require(not self.pending, "transition-pending")
        require(self.worker == "stopped" and self.state["authority"]["status"] == "released"
                and self.state["closedBy"] is None, "not-released")
        self._verify(self.state["selected"])
        self._activate()
