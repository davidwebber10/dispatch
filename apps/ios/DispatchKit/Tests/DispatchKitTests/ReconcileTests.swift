import Testing
@testable import DispatchKit

@Suite struct ReconcileTests {
    @Test func tailKeepsNewerBroadcastRows() { #expect(Reconcile.tail(current: rows(58...61), fetched: rows(1...60)).map(\.i) == Array(1...61)) }

    @Test func tailOfAnEmptyLogKeepsWhatIsShown() {
        #expect(Reconcile.tail(current: rows(1...3), fetched: []).map(\.i) == [1, 2, 3])
        #expect(Reconcile.tail(current: [], fetched: rows(1...3)).map(\.i) == [1, 2, 3])
    }

    @Test func refreshAddsOnOverlapAndReplacesOnAGap() {
        #expect(Reconcile.refresh(current: rows(1...60), fetched: rows(41...100)).map(\.i) == Array(1...100))
        #expect(Reconcile.refresh(current: rows(1...60), fetched: rows(200...259)).map(\.i) == Array(200...259))
    }

    @Test func refreshKeepsARowThatTheSocketGaveDuringTheLoad() {
        // The tail answer was built before row 64 came over the socket: rows 61 to 63 must still be added.
        let current = rows(1...60) + [row(64, .unii, "m64")]
        #expect(Reconcile.refresh(current: current, fetched: rows(4...63)).map(\.i) == Array(1...64))
    }

    @Test func refreshOfARunThatFollowsWithNoGapAdds() {
        #expect(Reconcile.refresh(current: rows(1...60), fetched: rows(61...120)).map(\.i) == Array(1...120))
        #expect(Reconcile.refresh(current: [], fetched: rows(1...3)).map(\.i) == [1, 2, 3])
        #expect(Reconcile.refresh(current: rows(1...3), fetched: []).map(\.i) == [1, 2, 3])
    }

    @Test func olderHasNoRowTwoTimes() { #expect(Reconcile.older(current: rows(41...100), fetched: rows(1...45)).map(\.i) == Array(1...100)) }
}
