import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { TicketingPage } from './ticketing';
import { PrinterSetupService } from '../../../../core/services/printer-setup.service';
import { AlertService } from '../../../../core/services/alert.service';
import { environment } from '../../../../../environments/environment';

describe('TicketingPage', () => {
  let component: TicketingPage;
  let fixture: ComponentFixture<TicketingPage>;
  let httpMock: HttpTestingController;
  let printTicketImage: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    printTicketImage = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      queueMicrotask(() => callback(0));
      return 1;
    });

    await TestBed.configureTestingModule({
      imports: [TicketingPage, HttpClientTestingModule],
      providers: [
        provideRouter([]),
        {
          provide: PrinterSetupService,
          useValue: {
            printTicketImage,
            isConnected: () => false,
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(TicketingPage);
    component = fixture.componentInstance;
    httpMock = TestBed.inject(HttpTestingController);
    fixture.detectChanges();

    // Satisfy ngOnInit's fare-settings + trips requests.
    httpMock.expectOne(`${environment.apiUrl}/api/fare-settings`).flush({
      minimum_fare: 10,
      base_distance_km: 4,
      rate_per_km: 2,
      regular_discount_percent: 0,
      student_discount_percent: 20,
      senior_citizen_discount_percent: 20,
      pwd_discount_percent: 20,
    });
    httpMock.expectOne(`${environment.apiUrl}/api/conductor/trips`).flush([]);
    await fixture.whenStable();
  });

  afterEach(() => {
    httpMock.verify();
    vi.unstubAllGlobals();
  });

  it('prints the receipt after a successful ticket submission', async () => {
    component.selectedTripId.set(1);
    component.trips.set([
      {
        id: 1,
        trip_number: 1,
        status: 'ongoing',
        departure_time: new Date().toISOString(),
        grand_total: 0,
        ticket_number_start: null,
        ticket_number_end: null,
        ticket_passenger_count: '0',
        BusModel: { id: 1, bus_number: 'BUS-01', plate_number: 'ABC-123', capacity: 40 },
        Route: { id: 1, origin: 'Manila', destination: 'Baguio', distance_km: 250 },
      },
    ]);
    component.ticketForm.patchValue({
      boarding_km: 0,
      dropping_km: 5,
      quantities: { regular: 1, student: 1, senior_citizen: 1, pwd: 0 },
    });

    // 5 km is past the 4 km base distance: 5 × 2 = ₱10 regular, ₱8 with a 20% discount.
    expect(component.totalPassengers()).toBe(3);
    expect(component.totalFare()).toBe(26);
    expect(component.ticketNumberPreview()).toBe('1-3');

    component.trips.update((trips) =>
      trips.map((trip) => ({ ...trip, ticket_passenger_count: '3' })),
    );
    component.ticketForm.patchValue({
      quantities: { regular: 1, student: 0, senior_citizen: 0, pwd: 0 },
    });
    expect(component.ticketNumberPreview()).toBe('4');

    component.trips.update((trips) =>
      trips.map((trip) => ({ ...trip, ticket_passenger_count: '4' })),
    );
    component.ticketForm.patchValue({
      quantities: { regular: 0, student: 1, senior_citizen: 1, pwd: 0 },
    });
    expect(component.ticketNumberPreview()).toBe('5-6');

    component.trips.update((trips) =>
      trips.map((trip) => ({ ...trip, ticket_passenger_count: '0' })),
    );
    component.ticketForm.patchValue({
      quantities: { regular: 1, student: 1, senior_citizen: 1, pwd: 0 },
    });

    component.printTicketSubmit();

    const req = httpMock.expectOne(`${environment.apiUrl}/api/conductor/trips/1/tickets`);
    expect(req.request.body).toEqual({
      boarding_km: 0,
      dropping_km: 5,
      passengers: [
        { category: 'regular', quantity: 1 },
        { category: 'student', quantity: 1 },
        { category: 'senior_citizen', quantity: 1 },
      ],
    });
    req.flush({
      ticket: {
        id: 501,
        ticket_number: '1-3',
        boarding_point: 'Manila',
        dropping_point: 'Baguio',
        distance_km: 5,
        fare: 26,
        passenger_count: 3,
        passengers: [
          { category: 'regular', quantity: 1, unit_fare: 10, subtotal: 10 },
          { category: 'student', quantity: 1, unit_fare: 8, subtotal: 8 },
          { category: 'senior_citizen', quantity: 1, unit_fare: 8, subtotal: 8 },
        ],
      },
    });

    // Let the modal render so the receipt content element exists before the
    // component's own double-rAF wait resolves and reads it.
    fixture.detectChanges();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(printTicketImage).toHaveBeenCalledTimes(1);
    const printedReceipt = printTicketImage.mock.calls[0][0] as HTMLElement;
    expect(printedReceipt.textContent).toContain('#1-3');
    expect(printedReceipt.textContent).toContain('BUS NO:');
    expect(printedReceipt.textContent).toContain('Total:');
    expect(printedReceipt.textContent).not.toContain('PLATE NO:');
    expect(component.pendingPrintResolution()?.action).toBe('confirm');

    component.confirmPrintedTicket();
    const confirmRequest = httpMock.expectOne(`${environment.apiUrl}/api/conductor/tickets/501/confirm-print`);
    confirmRequest.flush({
      ticket: { id: 501, status: 'issued' },
      trip: {
        id: 1,
        grand_total: 26,
        ticket_number_start: '1',
        ticket_number_end: '3',
      },
    });
    await fixture.whenStable();

    // Recording a confirmed print refreshes trips and passenger counts.
    httpMock.expectOne(`${environment.apiUrl}/api/conductor/trips`).flush([]);
    httpMock.expectOne(`${environment.apiUrl}/api/conductor/trips/1/passenger-counts`).flush([]);
  });

  it('voids a ticket and reports a disconnected printer without recording a fare', async () => {
    const printer = TestBed.inject(PrinterSetupService);
    vi.spyOn(printer, 'isConnected').mockReturnValue(false);
    printTicketImage.mockRejectedValue(new Error('Printer not connected.'));

    component.selectedTripId.set(1);
    component.trips.set([
      {
        id: 1,
        trip_number: 1,
        status: 'ongoing',
        departure_time: new Date().toISOString(),
        grand_total: 0,
        ticket_number_start: null,
        ticket_number_end: null,
        ticket_passenger_count: 0,
        ticket_number_count: 0,
        BusModel: { id: 1, bus_number: 'BUS-01', plate_number: 'ABC-123', capacity: 40 },
        Route: { id: 1, origin: 'Manila', destination: 'Baguio', distance_km: 250 },
      },
    ]);
    component.ticketForm.patchValue({
      boarding_km: 0,
      dropping_km: 5,
      quantities: { regular: 1, student: 0, senior_citizen: 0, pwd: 0 },
    });

    const alertService = TestBed.inject(AlertService);
    const showError = vi.spyOn(alertService, 'error');
    component.printTicketSubmit();

    httpMock.expectOne(`${environment.apiUrl}/api/conductor/trips/1/tickets`).flush({
      ticket: {
        id: 502,
        ticket_number: '1',
        boarding_point: 'Manila',
        dropping_point: 'Baguio',
        distance_km: 5,
        fare: 10,
        passenger_count: 1,
        passengers: [{ category: 'regular', quantity: 1, unit_fare: 10, subtotal: 10 }],
      },
    });
    fixture.detectChanges();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const voidRequest = httpMock.expectOne(
      `${environment.apiUrl}/api/conductor/tickets/502/void-print`,
    );
    expect(voidRequest.request.body).toEqual({ reason: 'printer_disconnected' });
    voidRequest.flush({ ticket: { id: 502, status: 'voided' } });
    await fixture.whenStable();

    httpMock.expectNone(`${environment.apiUrl}/api/conductor/tickets/502/confirm-print`);
    expect(showError).toHaveBeenCalledWith(
      'Ticket Voided',
      expect.stringContaining('Bluetooth printer disconnected'),
    );
    expect(component.trips()[0].grand_total).toBe(0);
    expect(component.trips()[0].ticket_passenger_count).toBe(0);
  });

  it('voids a ticket when the conductor confirms no paper came out', async () => {
    component.selectedTripId.set(1);
    component.trips.set([
      {
        id: 1,
        trip_number: 1,
        status: 'ongoing',
        departure_time: new Date().toISOString(),
        grand_total: 0,
        ticket_number_start: null,
        ticket_number_end: null,
        ticket_passenger_count: 0,
        ticket_number_count: 0,
        BusModel: { id: 1, bus_number: 'BUS-01', plate_number: 'ABC-123', capacity: 40 },
        Route: { id: 1, origin: 'Manila', destination: 'Baguio', distance_km: 250 },
      },
    ]);
    component.ticketForm.patchValue({
      boarding_km: 0,
      dropping_km: 5,
      quantities: { regular: 1, student: 0, senior_citizen: 0, pwd: 0 },
    });

    const alertService = TestBed.inject(AlertService);
    const showError = vi.spyOn(alertService, 'error');
    component.printTicketSubmit();
    httpMock.expectOne(`${environment.apiUrl}/api/conductor/trips/1/tickets`).flush({
      ticket: {
        id: 503,
        ticket_number: '1',
        boarding_point: 'Manila',
        dropping_point: 'Baguio',
        distance_km: 5,
        fare: 10,
        passenger_count: 1,
        passengers: [{ category: 'regular', quantity: 1, unit_fare: 10, subtotal: 10 }],
      },
    });
    fixture.detectChanges();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(component.pendingPrintResolution()?.action).toBe('confirm');
    component.voidUnprintedTicket();
    const voidRequest = httpMock.expectOne(
      `${environment.apiUrl}/api/conductor/tickets/503/void-print`,
    );
    expect(voidRequest.request.body).toEqual({ reason: 'paper_or_printer_error' });
    voidRequest.flush({ ticket: { id: 503, status: 'voided' } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    httpMock.expectNone(`${environment.apiUrl}/api/conductor/tickets/503/confirm-print`);
    expect(showError).toHaveBeenCalledWith(
      'Ticket Voided',
      expect.stringContaining('No ticket came out of the printer'),
    );
    expect(component.trips()[0].grand_total).toBe(0);
    expect(component.trips()[0].ticket_passenger_count).toBe(0);
  });
});