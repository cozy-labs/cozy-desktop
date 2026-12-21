module SettingsTest exposing (suite)

import Data.Status exposing (Status(..))
import Expect
import Html.Attributes exposing (attribute)
import I18n
import Test exposing (..)
import Test.Html.Event as Event
import Test.Html.Query as Query
import Test.Html.Selector as Selector
import Window.Tray.Settings as Settings exposing (Msg(..))


suite : Test
suite =
    describe "Window.Tray.Settings"
        [ describe "desktop trash"
            [ test "can be opened" <|
                \_ ->
                    Settings.init "1.0.0"
                        |> button "Settings See the trash"
                        |> Event.simulate Event.click
                        |> Event.expect OpenDesktopTrash
            , test "is not emptied without confirmation" <|
                \_ ->
                    Settings.init "1.0.0"
                        |> confirmEmptying False
                        |> button "Settings Empty the trash"
                        |> Query.hasNot [ busy ]
            , test "shows it is being emptied once confirmed" <|
                \_ ->
                    Settings.init "1.0.0"
                        |> confirmEmptying True
                        |> button "Settings Empty the trash"
                        |> Query.has [ busy ]
            , test "can be emptied again after a success" <|
                \_ ->
                    Settings.init "1.0.0"
                        |> confirmEmptying True
                        |> update (DesktopTrashEmptied True)
                        |> Expect.all
                            [ button "Settings Empty the trash" >> Query.hasNot [ busy ]
                            , view >> Query.hasNot [ failure ]
                            ]
            , test "tells when some documents could not be deleted" <|
                \_ ->
                    Settings.init "1.0.0"
                        |> confirmEmptying True
                        |> update (DesktopTrashEmptied False)
                        |> Expect.all
                            [ button "Settings Empty the trash" >> Query.hasNot [ busy ]
                            , view >> Query.has [ failure ]
                            ]
            , test "is not purged automatically by default" <|
                \_ ->
                    Settings.init "1.0.0"
                        |> Expect.all
                            [ autoPurge >> Query.has [ Selector.checked False ]
                            , autoPurge >> Event.simulate (Event.check True) >> Event.expect (SetAutoPurge True)
                            ]
            , test "shows when it is purged automatically" <|
                \_ ->
                    Settings.init "1.0.0"
                        |> update (AutoPurgeSet True)
                        |> autoPurge
                        |> Query.has [ Selector.checked True ]
            ]
        ]


update : Msg -> Settings.Model -> Settings.Model
update msg model =
    Settings.update msg model |> Tuple.first


confirmEmptying : Bool -> Settings.Model -> Settings.Model
confirmEmptying confirmed =
    update (GotConfirmation ( Settings.emptyDesktopTrashConfirmationId, confirmed ))


view : Settings.Model -> Query.Single Msg
view model =
    Settings.view (I18n.helpers I18n.defaultLocale) UpToDate model
        |> Query.fromHtml


button : String -> Settings.Model -> Query.Single Msg
button label model =
    view model
        |> Query.find [ Selector.tag "a", Selector.containing [ Selector.text label ] ]


autoPurge : Settings.Model -> Query.Single Msg
autoPurge model =
    view model |> Query.find [ Selector.id "auto-purge" ]


busy : Selector.Selector
busy =
    Selector.attribute (attribute "aria-busy" "true")


failure : Selector.Selector
failure =
    Selector.text "Settings Some documents could not be deleted."
