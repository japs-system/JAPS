import { Component, ElementRef, inject, signal, computed, viewChild, OnInit } from '@angular/core';
import { NumericInput } from '../../../../shared/directives/numeric-input.directive';
import { HttpClient } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { CurrencyPipe, DatePipe, DecimalPipe } from '@angular/common';
import { AlertService } from '../../../../core/services/alert.service';
import { PrinterSetupService } from '../../../../core/services/printer-setup.service';
import { environment } from '../../../../../environments/environment';
import { TicketPassengerLine } from '../../../../shared/models/ticket.models';
import { RouteSummary, routeDisplayName } from '../../../../shared/models/route.models';
import { firstValueFrom } from 'rxjs';

export interface Trip {
  id: number;
  trip_number: number;
  status: 'scheduled' | 'ongoing' | 'completed' | 'cancelled';
  departure_time: string;
  grand_total: number;
  ticket_number_start: string | null;
  ticket_number_end: string | null;
  ticket_passenger_count?: number | string;
  ticket_number_count?: number | string;
  BusModel?: {
    id: number;
    bus_number: string;
    plate_number: string;
    capacity: number;
  };
  Route?: RouteSummary;
}

export interface FareSettings {
  minimum_fare: number;
  base_distance_km: number;
  rate_per_km: number;
  regular_discount_percent: number;
  student_discount_percent: number;
  senior_citizen_discount_percent: number;
  pwd_discount_percent: number;
}

export interface PassengerCount {
  id: number;
  category: string;
  count: number;
}

export interface RouteStopPoint {
  name: string;
  km_from_origin: number;
}

interface PendingPrintResolution {
  ticketId: number;
  tripId: number;
  passengerCount: number;
  action: 'confirm' | 'void' | 'record';
  reason?: 'printer_disconnected' | 'paper_or_printer_error' | 'print_request_failed';
  failureMessage?: string;
}

export const PASSENGER_CATEGORIES = ['regular', 'student', 'senior_citizen', 'pwd'] as const;
export type PassengerCategory = (typeof PASSENGER_CATEGORIES)[number];

/** Default passenger mix for a new ticket: one regular passenger. */
const DEFAULT_QUANTITIES: Record<PassengerCategory, number> = {
  regular: 1,
  student: 0,
  senior_citizen: 0,
  pwd: 0,
};

/** Passenger counts after a ticket is printed: everything back to 0. */
const EMPTY_QUANTITIES: Record<PassengerCategory, number> = {
  regular: 0,
  student: 0,
  senior_citizen: 0,
  pwd: 0,
};

@Component({
  selector: 'app-ticketing',
  imports: [NumericInput, ReactiveFormsModule, CurrencyPipe, DatePipe, DecimalPipe],
  templateUrl: './ticketing.html',
  styleUrl: './ticketing.css',
})
export class TicketingPage implements OnInit {
  private http = inject(HttpClient);
  private alertService = inject(AlertService);
  private printerSetup = inject(PrinterSetupService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private fb = inject(FormBuilder);

  private readonly API = `${environment.apiUrl}/api/conductor`;
  readonly routeDisplayName = routeDisplayName;

  trips = signal<Trip[]>([]);
  specialTripCount = signal(0);
  selectedTripId = signal<number | null>(null);
  selectedTrip = computed(() => this.trips().find((t) => t.id === this.selectedTripId()) || null);
  ticketNumberPreview = computed(() => {
    const trip = this.selectedTrip();
    const issuedPassengers =
      Number(trip?.ticket_number_count ?? trip?.ticket_passenger_count) ||
      this.passengerCounts().reduce((sum, item) => sum + Number(item.count), 0);
    const start = issuedPassengers + 1;
    const count = this.totalPassengers();
    const end = start + Math.max(count, 1) - 1;
    return start === end ? String(start) : `${start}-${end}`;
  });
  fareSettings = signal<FareSettings | null>(null);
  routeStops = signal<RouteStopPoint[]>([]);

  passengerCounts = signal<PassengerCount[]>([]);
  ticketForm: FormGroup;
  isPrinting = signal(false);
  /** True while a receipt is being sent to the thermal printer. */
  isSendingToPrinter = signal(false);
  pendingPrintResolution = signal<PendingPrintResolution | null>(null);
  isResolvingPrint = signal(false);

  readonly CATEGORIES = PASSENGER_CATEGORIES;
  // Mirror of the form's value as a signal so fares below can be computed reactively.
  private formValue = signal<any>({});

  /** Full fare for the selected stops, before any category discount. */
  baseFare = computed(() => {
    const settings = this.fareSettings();
    const { boarding_km, dropping_km } = this.formValue();
    if (!settings || boarding_km == null || dropping_km == null) return 0;
    const distance = Math.abs(Number(dropping_km) - Number(boarding_km));
    if (distance <= 0) return 0;
    const minFare = Number(settings.minimum_fare);
    const baseDistanceKm = Number(settings.base_distance_km);
    const ratePerKm = Number(settings.rate_per_km);
    // Within the base distance the minimum fare applies; beyond it, distance × rate per km.
    return distance <= baseDistanceKm ? minFare : distance * ratePerKm;
  });

  /** Per-category lines for the passengers currently encoded (quantity > 0 only).
   *  Same formula as the server's printTicket, which recomputes and is authoritative. */
  fareLines = computed<TicketPassengerLine[]>(() => {
    const quantities = this.formValue().quantities ?? {};
    const base = this.baseFare();
    return PASSENGER_CATEGORIES.map((category) => {
      const quantity = Math.max(0, Math.floor(Number(quantities[category]) || 0));
      const unitFare = this.unitFare(category, base);
      return { category, quantity, unit_fare: unitFare, subtotal: +(unitFare * quantity).toFixed(2) };
    }).filter((l) => l.quantity > 0);
  });

  totalPassengers = computed(() => this.fareLines().reduce((sum, l) => sum + l.quantity, 0));
  totalFare = computed(() => +this.fareLines().reduce((sum, l) => sum + l.subtotal, 0).toFixed(2));

  // Thermal print modal
  showPrintModal = signal(false);
  lastPrintedTicket = signal<any | null>(null);
  private receiptContentRef = viewChild<ElementRef<HTMLElement>>('receiptContent');

  constructor() {
    this.ticketForm = this.fb.group({
      boarding_km: [null, Validators.required],
      dropping_km: [null, Validators.required],
      quantities: this.fb.group(
        Object.fromEntries(
          PASSENGER_CATEGORIES.map((c) => [c, [DEFAULT_QUANTITIES[c], [Validators.min(0)]]]),
        ),
      ),
    });
    this.formValue.set(this.ticketForm.getRawValue());
    this.ticketForm.valueChanges.subscribe(() =>
      this.formValue.set(this.ticketForm.getRawValue()),
    );
  }

  ngOnInit(): void {
    this.loadFareSettings();
    this.loadTrips(() => {
      // Check query params for active trip
      this.route.queryParams.subscribe((params) => {
        const tripId = Number(params['tripId']);
        if (tripId) {
          this.selectTrip(tripId);
        }
      });
    });

    // Boarding and dropping can't be the same stop.
    this.ticketForm.get('boarding_km')?.valueChanges.subscribe((val) => {
      const droppingKm = this.ticketForm.get('dropping_km')?.value;
      if (droppingKm !== null && Number(droppingKm) === Number(val)) {
        this.ticketForm.patchValue({ dropping_km: null });
      }
    });
  }

  loadFareSettings(): void {
    this.http
      .get<FareSettings>(`${environment.apiUrl}/api/fare-settings`, { withCredentials: true })
      .subscribe({
        next: (data) => {
          console.log('Fare settings loaded successfully:', data);
          this.fareSettings.set(data);
        },
        error: (err) => {
          console.error('Failed to load fare settings:', err);
          this.alertService.error('Error', 'Failed to load fare settings.');
        },
      });
  }

  loadTrips(callback?: () => void): void {
    this.http.get<Trip[]>(`${this.API}/trips`, { withCredentials: true }).subscribe({
      next: (data) => {
        const ongoingTrips = data.filter((trip) => trip.status === 'ongoing');
        this.specialTripCount.set(
          ongoingTrips.filter((trip) => trip.Route?.route_type === 'special').length,
        );
        this.trips.set(
          ongoingTrips.filter(
            (trip) =>
              trip.Route?.route_type !== 'special' && Number(trip.Route?.distance_km) > 0,
          ),
        );
        if (callback) callback();
      },
      error: () => this.alertService.error('Error', 'Failed to load assigned trips.'),
    });
  }

  selectTrip(tripId: number): void {
    if (!this.trips().some((trip) => trip.id === tripId)) {
      this.selectedTripId.set(null);
      this.routeStops.set([]);
      return;
    }
    this.selectedTripId.set(tripId);
    this.loadPassengerCounts(tripId);
    this.ticketForm.patchValue({ boarding_km: null, dropping_km: null });
    const routeId = this.selectedTrip()?.Route?.id;
    if (routeId) this.loadRouteStops(routeId);
  }

  loadRouteStops(routeId: number): void {
    this.http
      .get<RouteStopPoint[]>(`${this.API}/routes/${routeId}/stops`, { withCredentials: true })
      .subscribe({
        next: (data) => this.routeStops.set(data),
        error: () => this.alertService.error('Error', 'Failed to load route stops.'),
      });
  }

  getDroppingOptions(): RouteStopPoint[] {
    const boardingKm = this.ticketForm.get('boarding_km')?.value;
    return this.routeStops().filter(
      (s) => boardingKm === null || boardingKm === undefined || Number(s.km_from_origin) !== Number(boardingKm),
    );
  }

  computeDistance(): number {
    const boardingKm = this.ticketForm.get('boarding_km')?.value;
    const droppingKm = this.ticketForm.get('dropping_km')?.value;
    if (boardingKm === null || boardingKm === undefined || droppingKm === null || droppingKm === undefined) {
      return 0;
    }
    return Math.abs(Number(droppingKm) - Number(boardingKm));
  }

  loadPassengerCounts(tripId: number): void {
    this.passengerCounts.set([]);
    this.http
      .get<PassengerCount[]>(`${this.API}/trips/${tripId}/passenger-counts`, {
        withCredentials: true,
      })
      .subscribe({
        next: (data) => {
          if (this.selectedTripId() === tripId) this.passengerCounts.set(data);
        },
      });
  }

  private unitFare(category: string, base: number): number {
    // Whole pesos: round the per-passenger fare to the nearest peso (matches the server).
    return Math.round(base * (1 - this.getDiscountPercent(category) / 100));
  }

  quantity(category: string): number {
    return Number(this.formValue().quantities?.[category]) || 0;
  }

  changeQuantity(category: string, delta: number): void {
    const control = this.ticketForm.get(['quantities', category]);
    if (!control) return;
    control.setValue(Math.max(0, Math.floor(Number(control.value) || 0) + delta));
  }

  categoryUnitFare(category: string): number {
    return this.unitFare(category, this.baseFare());
  }

  printTicketSubmit(): void {
    if (this.ticketForm.invalid) {
      this.ticketForm.markAllAsTouched();
      return;
    }
    if (this.totalPassengers() === 0) {
      this.alertService.error('No passengers', 'Add at least one passenger to the ticket.');
      return;
    }

    const tripId = this.selectedTripId();
    if (!tripId) return;

    this.isPrinting.set(true);
    const formValue = this.ticketForm.getRawValue();
    const payload = {
      boarding_km: formValue.boarding_km,
      dropping_km: formValue.dropping_km,
      passengers: this.fareLines().map(({ category, quantity }) => ({ category, quantity })),
    };

    this.http
      .post<any>(`${this.API}/trips/${tripId}/tickets`, payload, { withCredentials: true })
      .subscribe({
        next: async (res) => {
          const ticketId = Number(res.ticket?.id);
          if (!Number.isInteger(ticketId) || ticketId <= 0) {
            this.isPrinting.set(false);
            this.alertService.error(
              'Ticket Not Printed',
              'The server did not return a valid ticket record. No fare or passenger count was recorded.',
            );
            return;
          }

          const passengers: TicketPassengerLine[] = res.ticket.passengers ?? this.fareLines();
          const printed = {
            ticketNumber: res.ticket.ticket_number,
            passengers,
            passengerCount:
              res.ticket.passenger_count ?? passengers.reduce((sum, line) => sum + line.quantity, 0),
            boardingPoint: res.ticket.boarding_point,
            droppingPoint: res.ticket.dropping_point,
            distance: res.ticket.distance_km,
            fare: res.ticket.fare,
            date: new Date(),
            route: this.selectedTrip()?.Route,
            bus: this.selectedTrip()?.BusModel,
          };

          this.trips.update((trips) =>
            trips.map((trip) =>
              trip.id === tripId
                ? {
                    ...trip,
                    ticket_number_count:
                      Number(trip.ticket_number_count ?? trip.ticket_passenger_count ?? 0) +
                      printed.passengerCount,
                  }
                : trip,
            ),
          );
          this.lastPrintedTicket.set(printed);
          this.showPrintModal.set(true);
          try {
            await this.waitForRender();
            await this.sendReceiptToPrinter();
          } catch (error) {
            const failure = this.describePrintFailure(error);
            this.pendingPrintResolution.set({
              ticketId,
              tripId,
              passengerCount: printed.passengerCount,
              action: 'void',
              reason: failure.reason,
              failureMessage: failure.message,
            });
            await this.voidUnprintedTicket();
            this.isPrinting.set(false);
            return;
          }

          this.pendingPrintResolution.set({
            ticketId,
            tripId,
            passengerCount: printed.passengerCount,
            action: 'confirm',
          });
          this.isPrinting.set(false);
        },
        error: (err) => {
          this.isPrinting.set(false);
          this.alertService.error('Error', err.error?.message ?? 'Failed to print ticket.');
        },
      });
  }

  /** Resolves after the browser has painted at least one frame, so a just-set signal
   *  (e.g. showPrintModal) is guaranteed to be reflected in the DOM before it's read. */
  private waitForRender(): Promise<void> {
    return new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }

  closePrintModal(): void {
    if (this.pendingPrintResolution()) return;
    this.showPrintModal.set(false);
  }

  async confirmPrintedTicket(): Promise<void> {
    const pending = this.pendingPrintResolution();
    if (!pending || !['confirm', 'record'].includes(pending.action)) return;

    this.isResolvingPrint.set(true);
    try {
      const result = await firstValueFrom(
        this.http.post<any>(
          `${this.API}/tickets/${pending.ticketId}/confirm-print`,
          {},
          { withCredentials: true },
        ),
      );
      this.trips.update((trips) =>
        trips.map((trip) =>
          trip.id === pending.tripId
            ? {
                ...trip,
                grand_total: result.trip.grand_total,
                ticket_number_start: result.trip.ticket_number_start,
                ticket_number_end: result.trip.ticket_number_end,
                ticket_passenger_count:
                  Number(trip.ticket_passenger_count ?? 0) + pending.passengerCount,
              }
            : trip,
        ),
      );
      this.ticketForm.get('quantities')?.reset(EMPTY_QUANTITIES);
      this.pendingPrintResolution.set(null);
      this.showPrintModal.set(false);
      this.alertService.success('Success', 'Ticket printed and recorded successfully.');
      this.loadTrips();
      this.loadPassengerCounts(pending.tripId);
    } catch {
      this.pendingPrintResolution.update((current) =>
        current ? { ...current, action: 'record' } : current,
      );
      this.alertService.error(
        'Ticket Printed, Not Recorded',
        'The printer output was confirmed, but the system could not record the ticket. Do not reprint it. Retry recording this pending ticket when the connection is restored.',
      );
    } finally {
      this.isResolvingPrint.set(false);
    }
  }

  async voidUnprintedTicket(): Promise<void> {
    const pending = this.pendingPrintResolution();
    if (!pending || pending.action === 'record') return;

    this.isResolvingPrint.set(true);
    try {
      await firstValueFrom(
        this.http.post(
          `${this.API}/tickets/${pending.ticketId}/void-print`,
          { reason: pending.reason ?? 'paper_or_printer_error' },
          { withCredentials: true },
        ),
      );
      this.pendingPrintResolution.set(null);
      this.showPrintModal.set(false);
      this.alertService.error(
        'Ticket Voided',
        pending.failureMessage ??
          'No ticket came out of the printer. The ticket was voided and was not recorded. Check the paper and printer before issuing a new ticket.',
      );
    } catch {
      this.pendingPrintResolution.update((current) =>
        current ? { ...current, action: 'void' } : current,
      );
      this.alertService.error(
        'Ticket Not Yet Voided',
        'The ticket remains pending and is excluded from totals and ticket lists. Do not reprint it. Restore the system connection and retry voiding this ticket.',
      );
    } finally {
      this.isResolvingPrint.set(false);
    }
  }

  /** Prints another copy of the receipt shown in the modal on the thermal printer. */
  reprintReceipt(): void {
    this.sendReceiptToPrinter().catch((error) => {
      const failure = this.describePrintFailure(error);
      this.alertService.error(
        'Reprint Failed',
        `The original ticket remains recorded. ${failure.message.replace('The ticket was voided and was not recorded. ', '')}`,
      );
    });
  }

  /** Sends the receipt currently rendered in the modal to the thermal printer. */
  private async sendReceiptToPrinter(): Promise<void> {
    const ticket = this.lastPrintedTicket();
    if (!ticket) throw new Error('Ticket preview is not available for printing.');
    const receiptElement = this.receiptContentRef()?.nativeElement;
    if (!receiptElement) throw new Error('Ticket preview is not available for printing.');

    this.isSendingToPrinter.set(true);
    try {
      await this.printerSetup.printTicketImage(receiptElement);
    } finally {
      this.isSendingToPrinter.set(false);
    }
  }

  private describePrintFailure(error: unknown): {
    reason: 'printer_disconnected' | 'paper_or_printer_error' | 'print_request_failed';
    message: string;
  } {
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (/paper|out of paper|media|cover open/i.test(message)) {
      return {
        reason: 'paper_or_printer_error',
        message:
          'The printer reported a paper or cover problem. The ticket was voided and was not recorded. Reload the paper and check the printer before issuing a new ticket.',
      };
    }

    if (
      !this.printerSetup.isConnected() ||
      (error instanceof DOMException &&
        ['NetworkError', 'InvalidStateError', 'NotFoundError'].includes(error.name))
    ) {
      return {
        reason: 'printer_disconnected',
        message:
          'The Bluetooth printer disconnected before completing the ticket request. The ticket was voided and was not recorded. Reconnect and check the paper before issuing a new ticket.',
      };
    }

    return {
      reason: 'print_request_failed',
      message:
        'The printer did not complete the ticket request. The ticket was voided and was not recorded. Check the Bluetooth connection, printer power, and paper before trying again.',
    };
  }

  getDiscountPercent(category: string, settings: FareSettings | null = this.fareSettings()): number {
    if (!settings) return 0;
    switch (category) {
      case 'regular':
        return Number(settings.regular_discount_percent);
      case 'student':
        return Number(settings.student_discount_percent);
      case 'senior_citizen':
        return Number(settings.senior_citizen_discount_percent);
      case 'pwd':
        return Number(settings.pwd_discount_percent);
      default:
        return 0;
    }
  }

  getCategoryLabel(cat: string): string {
    const labels: Record<string, string> = {
      regular: 'Regular',
      student: 'Student',
      senior_citizen: 'Senior Citizen',
      pwd: 'PWD',
    };
    return labels[cat] ?? cat;
  }
}